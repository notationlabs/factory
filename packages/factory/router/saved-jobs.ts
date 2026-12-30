import type { JobEntry } from "../contracts/outpost.ts";
import type { Program } from "../deployer/index.ts";
import { report } from "../workflows/reviewed-pull-request.ts";
import {
  type Attempt, type Base, type Candidate, type JobFile, type JobRequest, type JobState, type JobStep, type JobVerdict,
  type NewJob, splitComment, startJob, StepError,
} from "./jobs.ts";

// Version 0.14 saved how far a job was in a process that the hub knew. This file continues such a job in
// `reviewedPullRequest`, which has the same process. It answers the workflow's first steps from the old record, and gives
// the runs that haven't ended to the steps that ask for the same work. Delete it once no hub has jobs from 0.14.

type Test = { name: string; status: "passed" | "failed" | "skipped" };
type OldResult = JobVerdict & { tests?: Test[] };

type OldWorkflow = Required<Pick<JobEntry, "container" | "nodes" | "requiredChecks">>;

export type OldJob = Omit<JobRequest, "container" | "secrets"> & {
  workflow: OldWorkflow;
  container?: Omit<JobRequest["container"], "id">;
  branch: string;
  base?: Base;
  candidate?: Candidate;
  attempts: Record<string, Attempt>;
  results: Record<string, OldResult>;
  publication?: { files: JobFile[]; date: string; summary: string };
  checks?: { pending: string[]; failed: string[] };
  /** The parts of a review that the hub was posting. */
  history?: string[];
  repairs: number;
  findings?: string;
  outcome?: string;
};

/** What the workflow's steps can still use from the old record. */
export type OldProgress = {
  builder: string;
  base: Base;
  candidate?: Candidate;
  attempts: Record<string, Attempt>;
  results: Record<string, OldResult>;
  publication?: OldJob["publication"];
  findings: string;
  /** Whether the builder hasn't published its latest round. */
  building: boolean;
  /** How many of the next builds are the ones that made `candidate`. All but the last of them were rejected. */
  builds: number;
  /** Whether an agent rejected the current one of these builds. */
  rejected?: boolean;
};

/** A job that the router gave to the queue of version 0.14 in the minutes after the hub's upgrade. */
type MisplacedJob = NewJob & Pick<OldJob, "branch" | "outcome">;

export const isOldJob = (job: JobState | OldJob | MisplacedJob): job is OldJob | MisplacedJob => !("steps" in job);

/** The secrets that a job can use. The hub may still have the config that 0.14 evaluated, with secrets on each node. */
export const jobSecrets = (entry: Pick<JobEntry, "nodes"> & Partial<Pick<JobEntry, "secrets">>) =>
  entry.secrets ?? (entry.nodes ?? []).flatMap(({ secrets }) => secrets);

/** The record of a job from a router of version 0.14, which gives the queue no program. */
export const startOldJob = (request: Omit<NewJob, "program">): OldJob => ({
  ...request, workflow: request.workflow as OldWorkflow, branch: startJob(request).branch, attempts: {}, results: {}, repairs: 0,
});

/** Returns today's form of a job that the queue of version 0.14 saved, and its program. */
export const readOldJob = async (
  old: OldJob | MisplacedJob, savedProgram: (nodes: OldWorkflow["nodes"], requiredChecks: string[]) => Promise<Program>, now = Date.now(),
): Promise<{ job: JobState; program: Program }> => {
  if (old.workflow) {
    const { nodes, requiredChecks } = old.workflow as OldWorkflow;
    return { job: upgradeJob(old as OldJob, now), program: await savedProgram(nodes, requiredChecks) };
  }
  const { program, branch, repo, connection, origin, issue, name, action, delivery, agents, container, containers, secrets } = old as MisplacedJob;
  const job = startJob({ repo, connection, origin, issue, name, action, delivery, agents, container, containers, secrets }, now);
  // Version 0.14 stops a job without nodes if it gets the chance to run it.
  const outcome = old.outcome ?? (program ? undefined : `Job **${name}** can't continue after the hub's upgrade. Add its label again.`);
  return { job: { ...job, branch, ...(outcome && { outcome }) }, program: program ?? { main: "", modules: {} } };
};

export const upgradeJob = (old: OldJob, now = Date.now()): JobState => {
  const { workflow: { nodes, requiredChecks, container }, agents, branch, base, candidate, attempts, results, publication } = old;
  const { repo, connection, origin, issue, name, action, delivery, outcome } = old;
  const job: JobState = {
    ...startJob({
      repo, connection, origin, issue, name, action, delivery, agents,
      secrets: [...new Set(jobSecrets({ nodes }))],
      container: { ...old.container, id: container },
    }, now),
    branch,
    ...(outcome && { outcome }),
  };
  if (candidate) {
    const checks = old.checks && {
      ...old.checks, passed: requiredChecks.filter((check) => ![...old.checks!.pending, ...old.checks!.failed].includes(check)),
    };
    const parts = old.history ?? (outcome ? splitComment(report(`### ${name} at ${candidate.head}`, outcome, nodes, results, checks)) : []);
    job.notices = parts.map((text, index) => ({
      issue: candidate.pull, text, marker: `${branch}:${candidate.head}:${outcome ? "end" : "review"}:${index}`,
    }));
  }
  if (base && !outcome) {
    const builder = nodes[0].id;
    const building = !results[builder] || Boolean(publication);
    // A build that integrates a new base counts as a repair here, if the job had none before it.
    const builds = !candidate ? 0 : building ? Math.max(1, old.repairs) : old.repairs + 1;
    job.old = { builder, base, candidate, attempts, results, publication, building, builds, findings: old.findings ?? "" };
  }
  return job;
};

const failures = (tests: Test[] = []) =>
  tests.filter(({ status }) => status !== "passed").map(({ name, status }) => `${name} ${status}`).join(", ");

/**
 * Returns the outcome of a new step that the job already did before the upgrade. If a run is still doing the step, gives
 * its attempt to the step.
 */
export const answerFromOld = (job: JobState, step: JobStep): { outcome: unknown } | undefined => {
  const old = job.old!;
  const { base, candidate, results, attempts } = old;
  // The rounds before the current one only have to lead the workflow to where the job was.
  const past = old.builds > 0 || old.building;
  const adopt = (id: string) => {
    step.attempt = attempts[id];
    delete attempts[id];
    return undefined;
  };
  switch (step.kind) {
    case "lock":
      // The job had its turn before the jobs behind it.
      step.since = 0;
      return;
    case "base": {
      const kinds = job.steps.map(({ kind }) => kind);
      // After these steps, the workflow asks whether the base moved.
      const moved = Math.max(kinds.lastIndexOf("checks"), kinds.lastIndexOf("merge")) > kinds.lastIndexOf("publish");
      return moved ? undefined : { outcome: base };
    }
    case "edit": {
      const { publication, builder } = old;
      if (old.builds > 0) {
        old.builds--;
        old.rejected = false;
        const summary = results[builder]?.summary ?? "An earlier build.";
        return { outcome: { base: { ...base, sha: candidate!.base }, branch: job.branch, summary, paths: [], date: "" } };
      }
      delete job.old;
      if (!old.building) return;
      if (!publication) return adopt(builder);
      const { files, summary, date } = publication;
      return { outcome: { base, candidate, branch: job.branch, summary, date, files, paths: files.map(({ path }) => path) } };
    }
    case "publish":
      return { outcome: { base: { ...base, sha: candidate!.base }, candidate, branch: job.branch } };
    case "exec": {
      const id = step.args.name.replace(/ check$/, "");
      const tests = past ? [{ name: "earlier check", status: "passed" }] : results[id]?.tests;
      if (tests) return { outcome: { code: 0, stdout: JSON.stringify(tests), stderr: "", commit: candidate!.head } };
      return adopt(id);
    }
    case "review": {
      const id = step.args.name;
      if (past) {
        const verdict = old.rejected ? "approved" : "fix";
        old.rejected = true;
        // The workflow adds the agent's name again.
        const findings = old.findings.startsWith(`${id}: `) ? old.findings.slice(id.length + 2) : old.findings;
        const summary = verdict === "fix" && findings || "An earlier review.";
        return { outcome: { verdict, summary, commit: candidate!.head } };
      }
      if (!results[id]) return adopt(id);
      const { verdict, summary, tests } = results[id];
      // The workflow adds the failed tests again.
      const evidence = `${failures(tests)}. `;
      return { outcome: { verdict, summary: summary.startsWith(evidence) ? summary.slice(evidence.length) : summary, commit: candidate!.head } };
    }
    case "checks":
      return past ? { outcome: { commit: candidate!.head, passed: step.args.names, failed: [], pending: [] } } : undefined;
    case "comment":
      return past ? { outcome: null } : undefined;
  }
};

/**
 * Accepts the report of an old runner, which ran a node's check and its agent in the same run. The check's step gets the
 * test results, and the agent's step gets the verdict when the workflow asks for it.
 */
export const acceptOldCheck = (job: JobState, name: string, result: OldResult, commit: string) => {
  const { verdict, summary, tests } = result;
  if (!["approved", "fix", "blocked"].includes(verdict) || typeof summary !== "string" || !summary.trim()) {
    throw new StepError(`${name} returned an invalid result for ${commit}.`);
  }
  if (verdict === "blocked") throw new StepError(`${name} was blocked. ${summary}`);
  job.old!.results[name.replace(/ check$/, "")] = { verdict, summary };
  return { code: 0, stdout: JSON.stringify(tests ?? []), stderr: "", commit };
};
