import type { JobEntry, JobNode, OutpostConfig } from "../contracts/outpost.ts";
import { allowsRepo } from "../lib/repos.ts";
import { BUILD_POLL_MS, BUILD_WAIT_MS } from "./deliveries.ts";
import type { RouterStore } from "./handle.ts";
import { LOST_AFTER_MS, REPLY_TTL_MS, signTicket, signTokenTicket, type Run, type RunReport } from "./run.ts";

export type JobIssue = { number: number; title: string; body: string | null };
export type JobFile = { path: string; mode: "100644" | "100755"; content: string | null };
export type JobTest = { name: string; status: "passed" | "failed" | "skipped" };
export type JobVerdict = { verdict: "approved" | "fix" | "blocked"; summary: string; tests?: JobTest[] };
type Base = { branch: string; sha: string };
type Candidate = { head: string; pull: number; base: string };

export type JobAction =
  | { kind: "base" }
  | { kind: "checks"; head: string; names: string[] }
  | { kind: "publish"; base: Base; branch: string; issue: JobIssue; summary: string; previous?: Candidate; files: JobFile[]; date: string }
  | { kind: "merge"; base: Base; branch: string; candidate: Candidate }
  | { kind: "notice"; issue: number; pullRequest?: true; marker: string; text: string };

export type JobResponse =
  | { kind: "base"; base: Base }
  | { kind: "checks"; pending: string[]; failed: string[] }
  | { kind: "published"; candidate: Candidate }
  | { kind: "merged" | "notified" }
  | { kind: "blocked"; reason: string };

export type JobRun = {
  node: JobNode;
  passedChecks?: string[];
  issue: JobIssue;
  base: Base;
  candidate?: Candidate;
  results: Record<string, JobVerdict>;
  findings?: string;
};

export type JobSignal =
  | { kind: "claim" | "heartbeat" }
  | { kind: "lost" }
  | { kind: "finish"; report?: RunReport; text: string };

export type JobQueue = {
  enqueue(job: JobRequest): Promise<boolean>;
  signal(repo: string, run: string, event: JobSignal): Promise<boolean>;
};

export type JobRequest = {
  repo: string;
  connection: string;
  origin: string;
  issue: JobIssue;
  name: string;
  workflow: JobEntry;
  action: string;
  delivery: string;
  agents: OutpostConfig["agents"];
  container: Pick<OutpostConfig["containers"][string], "files" | "runTimeoutMs">;
};

const TURN_POLL_MS = 5 * 60_000;

type Attempt = { id: string; since: number; sent?: boolean; building?: boolean; retries: number };
export type JobWatch = { at: number; claimed?: boolean; end?: Extract<JobSignal, { kind: "finish" | "lost" }> };

export type JobState = JobRequest & {
  branch: string;
  base?: Base;
  candidate?: Candidate;
  attempts: Record<string, Attempt>;
  results: Record<string, JobVerdict>;
  publication?: { files: JobFile[]; date: string; summary: string };
  checks?: Extract<JobResponse, { kind: "checks" }>;
  history?: string[];
  missedHistory?: boolean;
  repairs: number;
  baseUpdates: number;
  findings?: string;
  outcome?: string;
  merged?: boolean;
  errors: number;
  checkingSince?: number;
  /** Whether the job is the one that can be reviewed and merged. It keeps its turn until it ends. */
  turn?: boolean;
  /** When the queue advances the job again, unless an agent finishes first. */
  wake?: number;
};

export const startJob = (request: JobRequest): JobState => ({
  ...request,
  branch: `factory/job-${request.issue.number}-${crypto.randomUUID()}`,
  attempts: {},
  results: {},
  repairs: 0,
  baseUpdates: 0,
  errors: 0,
});

/**
 * Returns the jobs that the queue can advance. A started job always continues. Others start in the order of the
 * queue, while fewer jobs run than each of them allows.
 */
export const activeJobs = (jobs: JobState[], maxParallel: (job: JobState) => number) => {
  const started = jobs.filter((job) => !job.outcome && job.base);
  let running = started.length;
  let limit = Math.min(...started.map(maxParallel));
  let full = false;
  return jobs.filter((job) => {
    if (job.outcome || job.base) return true;
    limit = Math.min(limit, maxParallel(job));
    // A job never overtakes an earlier one that can't start yet.
    full ||= running >= limit;
    if (!full) running++;
    return !full;
  });
};

/**
 * Returns the job whose turn it is to be reviewed and merged. Every merge moves the default branch, so a review of
 * another job at the same time would have to be repeated.
 */
export const jobInTurn = (jobs: JobState[]) =>
  jobs.find((job) => job.turn && !job.outcome) ?? jobs.find((job) => job.candidate && !job.outcome);

/** The runner claims the attempt before starting the agent. A second handoff can never claim it again. */
export const signalJob = (watch: JobWatch, event: JobSignal, now: number) => {
  if (watch.end) return event.kind === "finish" && watch.end.kind === "finish";
  if (event.kind === "claim") {
    if (watch.claimed) return false;
    watch.claimed = true;
  } else if (event.kind === "finish") {
    // A handoff can time out after the runner claims it. The outpost's error must not replace the runner's report.
    if (Boolean(event.report) !== Boolean(watch.claimed)) return false;
    watch.end = event;
  } else if (event.kind === "lost") {
    watch.end = { kind: "lost" };
  }
  watch.at = now;
  return true;
};

const revision = (job: JobState) => job.candidate?.head ?? job.base!.sha;

const dispatch = async (job: JobState, node: JobNode, id: string, store: RouterStore) => {
  const { connection, origin, repo, workflow, issue, candidate, base, results, findings } = job;
  const { container } = job;
  const agent = job.agents[node.agent];
  const binding = store.config.connections?.[connection]?.channel;
  const channel = binding ? store.channel(binding) : undefined;
  if (!channel || !store.deployer || !container || !agent) throw new Error("The job's agent, container or hub is unavailable.");
  const key = await store.rootKey();
  const expires = Date.now() + REPLY_TTL_MS;
  const ticket = { connection, run: id, job: repo, thread: { repo, issue: issue.number }, expires };
  const refresh = { repo, container: workflow.container, job: true, expires };
  const cloneToken = await channel.token(repo, { contents: "read" });
  const run: Run = {
    id, repo, trigger: job.name, container: workflow.container, runtimes: [agent.runtime],
    files: container.files, timeoutMs: container.runTimeoutMs,
    agent: { ...agent, id: node.agent },
    conversation: { id: `job-${id}` },
    job: {
      node, issue, base: base!, candidate, results, findings,
      ...(node.id === workflow.nodes.at(-1)!.id && { passedChecks: workflow.requiredChecks }),
    },
    cloneToken, tokens: [],
    reply: { url: `${origin}/relay`, ticket, signature: await signTicket(key, ticket), heartbeat: `${origin}/heartbeat` },
    refresh: { url: `${origin}/tokens`, ticket: refresh, signature: await signTokenTicket(key, refresh) },
  };
  return store.deployer.run(run);
};

const stop = (job: JobState, reason: string) => {
  job.outcome = `Job **${job.name}** stopped${job.candidate ? ` on #${job.candidate.pull}` : ""}. ${reason}`;
};

/** Captures each round before the next build clears the verdicts. */
const history = (job: JobState, conclusion: string) => {
  const { candidate, checks, workflow, results } = job;
  if (!candidate) return [];
  const lines = [`### ${job.name} at ${candidate.head}`, conclusion];
  for (const { id } of workflow.nodes) {
    const result = results[id];
    if (!result) continue;
    lines.push(`#### ${id} (${result.verdict})`, result.summary);
    if (result.tests?.length) {
      lines.push(result.tests.map(({ name, status }) => `- ${status} — ${name}`).join("\n"));
    }
  }
  if (checks) {
    lines.push("#### GitHub Actions");
    lines.push(workflow.requiredChecks.map((name) => {
      const status = checks.failed.includes(name) ? "failed" : checks.pending.includes(name) ? "pending" : "passed";
      return `- ${status} — ${name}`;
    }).join("\n"));
  }
  // Keep the marker and every test name even when a round needs several comments.
  const text = lines.join("\n\n");
  const comments = [];
  for (let start = 0; start < text.length;) {
    const limit = start + 60_000;
    let end = text.length <= limit ? text.length : text.lastIndexOf("\n", limit);
    if (end <= start) end = limit;
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
    comments.push(text.slice(start, end));
    start = end;
  }
  return comments;
};

const rebuild = (job: JobState, findings: string, conclusion: string) => {
  job.history = history(job, conclusion);
  delete job.checks;
  delete job.checkingSince;
  job.findings = findings;
  job.results = {};
};

const repair = (job: JobState, findings: string) => {
  if (++job.repairs > 3) return stop(job, `The repair limit was reached. ${findings}`);
  rebuild(job, findings, "The builder will repair these findings.");
};

const integrate = (job: JobState, base: Base) => {
  if (base.branch !== job.base!.branch) return stop(job, "The default branch changed.");
  // A busy default branch must not keep the rest of the repository's queue waiting forever.
  if (++job.baseUpdates > 10) return stop(job, "The default branch kept moving after ten updates.");
  job.base = base;
  const reviewed = job.workflow.nodes.some(({ id, needs }) => needs.length && job.results[id]);
  const next = reviewed ? "Factory will repeat the review." : "The builder will integrate it before the review.";
  rebuild(job, "The base moved. Integrate the new base and resolve any conflicts.", `The default branch moved to ${base.sha}. ${next}`);
};

/** Keeps long verdicts usable in later prompts and GitHub comments. */
const jobSummary = (text: string) => {
  const cut = "\n… (summary truncated)";
  return text.length <= 16_000 ? text : text.slice(0, 16_000 - cut.length).replace(/[\uD800-\uDBFF]$/, "") + cut;
};

const accept = (job: JobState, node: JobNode, report: RunReport, now: number) => {
  const result = report.job;
  if (report.commit !== revision(job) || !result || !["approved", "fix", "blocked"].includes(result.verdict) ||
      typeof result.summary !== "string" || !result.summary.trim()) {
    return stop(job, `${node.id} returned an invalid result for ${revision(job)}.`);
  }
  result.summary = jobSummary(result.summary);
  const tests = result.tests;
  if (tests !== undefined && (!node.check || !Array.isArray(tests) || tests.some((test) =>
    typeof test?.name !== "string" || !test.name.trim() || !["passed", "failed", "skipped"].includes(test.status)))) {
    return stop(job, `${node.id} supplied an invalid test report.`);
  }
  if (result.verdict === "blocked") {
    job.results[node.id] = result;
    return stop(job, `${node.id} was blocked on run ${job.attempts[node.id].id}. ${result.summary}`);
  }
  if (node.check) {
    if (!tests?.length) return stop(job, `${node.id} supplied no valid test report.`);
    const failed = tests.filter((test) => test.status !== "passed");
    if (failed.length) {
      result.verdict = "fix";
      const evidence = failed.map((test) => `${test.name} ${test.status}`).join(", ");
      result.summary = jobSummary(`${evidence}. ${result.summary}`);
    }
  }
  if (!node.needs.length) {
    if (result.verdict !== "approved" || !report.files?.length) return stop(job, `${node.id} supplied no changes. ${result.summary}`);
    job.publication = { files: report.files, summary: result.summary, date: new Date(now).toISOString() };
  }
  job.results[node.id] = result;
};

/**
 * Advances a saved job by a checkpoint. The queue saves new attempt IDs before dispatch
 * and the builder's changes before publication. Only the queue alarm advances the graph.
 * Without the `turn`, a job stops after it has published the first build.
 */
export const advanceJob = async (
  job: JobState, watches: Map<string, JobWatch>, store: RouterStore, now = Date.now(), turn = true,
): Promise<number | "done"> => {
  const { repo, workflow, connection, issue, branch, base, candidate } = job;
  const binding = store.config.connections?.[connection]?.channel;
  const channel = binding ? store.channel(binding) : undefined;
  if (!channel?.job) throw new Error(`Missing job channel ${connection}`);
  const act = (action: JobAction) => channel.job!(repo, action);
  if (candidate && job.outcome) job.history ??= history(job, job.outcome);
  if (candidate && job.history) {
    try {
      for (const [index, text] of job.history.entries()) {
        const marker = `${branch}:${candidate.head}:${job.outcome ? "end" : "review"}:${index}`;
        const result = await act({ kind: "notice", issue: candidate.pull, pullRequest: true, marker, text });
        if (result.kind !== "notified") throw new Error("The job could not post its review.");
      }
    } catch (error) {
      // A locked pull request must not prevent the issue from receiving its outcome.
      if (job.errors < 2) throw error;
      job.missedHistory = true;
    }
    if (job.outcome) job.history = [];
    else delete job.history;
  }
  if (job.outcome) {
    const text = jobSummary(job.outcome) + (job.missedHistory ? " Factory could not post the full review on the pull request." : "");
    const result = await act({ kind: "notice", issue: issue.number, marker: branch, text });
    if (result.kind !== "notified") throw new Error("The job could not post its result.");
    return "done";
  }
  const host = store.config.codeHost;
  const outpost = await store.outpost(repo);
  // Keep the declaration that matched the issue, but honour removal of the job or its access.
  const current = outpost?.jobs?.[job.name];
  if (!host || connection !== `${host.provider}/${host.connection}` || !allowsRepo(host.allow, repo) ||
      !current || !outpost?.containers[workflow.container]) {
    stop(job, "The repository or workflow is no longer configured.");
    return now;
  }
  for (const node of workflow.nodes) {
    const allowed = current.nodes.find((n) => n.id === node.id && n.agent === node.agent)?.secrets;
    if (node.secrets.some((secret) => !allowed?.includes(secret))) {
      stop(job, `The workflow no longer grants the required secrets to ${node.id}.`);
      return now;
    }
  }
  if (!base) {
    const result = await act({ kind: "base" });
    if (result.kind !== "base") throw new Error("The hub couldn't read the default branch.");
    job.base = result.base;
    return now;
  }
  if (job.publication) {
    const result = await act({ kind: "publish", issue, branch, base, previous: candidate, ...job.publication });
    if (result.kind === "blocked") stop(job, result.reason);
    else if (result.kind === "published") {
      job.candidate = result.candidate;
      delete job.history;
      delete job.findings;
    } else throw new Error("The hub couldn't publish the changes.");
    delete job.publication;
    return now;
  }
  if (candidate && !job.turn) {
    // The queue advances the job as soon as it's its turn. Until then, only check that it's still configured.
    if (!turn) return now + TURN_POLL_MS;
    // Jobs from before turns existed can already have a review running, or findings to repair.
    if (!Object.keys(job.attempts).length && !job.findings) {
      const latest = await act({ kind: "base" });
      if (latest.kind !== "base") throw new Error("The hub couldn't read the default branch.");
      if (latest.base.sha !== base.sha || latest.base.branch !== base.branch) {
        integrate(job, latest.base);
        job.turn = true;
        return now;
      }
    }
    job.turn = true;
  }
  const nodes = workflow.nodes;
  let wake = Infinity;
  for (const node of nodes) {
    const attempt = job.attempts[node.id];
    if (!attempt) continue;
    const watch = watches.get(attempt.id);
    const expiry = Math.max(watch?.at ?? 0, attempt.since) + LOST_AFTER_MS;
    const lost = (attempt.sent || watch?.claimed) && (now >= expiry || now >= attempt.since + REPLY_TTL_MS);
    if (watch?.end?.kind === "finish" && watch.end.report?.job) {
      accept(job, node, watch.end.report, now);
      delete job.attempts[node.id];
      if (job.outcome) return now;
    } else if (attempt.building && now - attempt.since >= BUILD_WAIT_MS) {
      stop(job, `The image for ${workflow.container} did not finish building.`);
      return now;
    } else if (watch?.end || lost) {
      if (attempt.retries >= 3) {
        const error = watch?.end?.kind === "finish" ? watch.end.text : "The runner stopped responding.";
        stop(job, `${node.id} exhausted its retries on run ${attempt.id}. ${error.slice(0, 1000)}`);
        return now;
      }
      job.attempts[node.id] = { id: crypto.randomUUID(), since: now, retries: attempt.retries + 1 };
      wake = now;
    } else if (!attempt.sent && !watch?.claimed) {
      if (attempt.building && store.deploys) {
        const build = await store.deploys.build(repo, workflow.container);
        if (build?.state === "failure" || build?.state === "cancelled") {
          stop(job, `The build for ${workflow.container} failed. ${build.url ?? ""}`);
          return now;
        }
        if (build?.state === "queued" || build?.state === "in_progress") {
          wake = Math.min(wake, now + BUILD_POLL_MS);
          continue;
        }
      }
      if (await dispatch(job, node, attempt.id, store) === "building") {
        attempt.building = true;
        wake = Math.min(wake, now + BUILD_POLL_MS);
      } else {
        attempt.sent = true;
        delete attempt.building;
        attempt.since = now;
        wake = Math.min(wake, now + LOST_AFTER_MS);
      }
    } else {
      wake = Math.min(wake, expiry);
    }
  }
  if (job.publication) return now;
  const rejected = Object.entries(job.results).filter(([, result]) => result.verdict === "fix");
  if (rejected.length) {
    if (Object.keys(job.attempts).length) return wake;
    repair(job, rejected.map(([id, result]) => `${id}: ${result.summary}`).join("\n"));
    return now;
  }
  const sign = nodes.at(-1)!;
  if (candidate && workflow.requiredChecks.length && !job.attempts[sign.id] &&
      sign.needs.every((id) => job.results[id]?.verdict === "approved")) {
    const checks = await act({ kind: "checks", head: candidate.head, names: workflow.requiredChecks });
    if (checks.kind !== "checks") throw new Error("The hub couldn't read CI results.");
    job.checks = checks;
    if (checks.failed.length) {
      repair(job, `GitHub Actions failed on ${candidate.head}. Fix ${checks.failed.join(", ")}.`);
      return now;
    }
    if (checks.pending.length) {
      // A conflict can prevent pull_request checks from starting at all.
      const latest = await act({ kind: "base" });
      if (latest.kind !== "base") throw new Error("The hub couldn't read the default branch.");
      if (latest.base.sha !== base.sha || latest.base.branch !== base.branch) {
        integrate(job, latest.base);
        return now;
      }
      job.checkingSince ??= now;
      if (now - job.checkingSince < 2 * 60 * 60 * 1000) return now + 30_000;
      stop(job, `Timed out waiting for ${checks.pending.join(", ")} on ${candidate.head}.`);
      return now;
    }
    delete job.checkingSince;
  }
  if (candidate && job.results[sign.id]?.verdict === "approved") {
    const result = await act({ kind: "merge", branch, base, candidate });
    if (result.kind === "merged") {
      job.merged = true;
      job.outcome = `Job **${job.name}** merged #${candidate.pull} at ${candidate.head}.`;
    } else if (result.kind === "blocked") stop(job, result.reason);
    else if (result.kind === "base") integrate(job, result.base);
    else throw new Error("The hub couldn't merge the approved changes.");
    return now;
  }
  for (const node of nodes) {
    if (job.results[node.id] || job.attempts[node.id] || !node.needs.every((id) => job.results[id]?.verdict === "approved")) continue;
    job.attempts[node.id] = { id: crypto.randomUUID(), since: now, retries: 0 };
    wake = now;
  }
  if (!Number.isFinite(wake)) throw new Error("The workflow cannot make progress.");
  return wake;
};
