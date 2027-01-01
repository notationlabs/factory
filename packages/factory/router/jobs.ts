import type { CreatedIssue, JobIssue } from "../contracts/job.ts";
import type { JobEntry, OutpostConfig } from "../contracts/outpost.ts";
import type { Program } from "../deployer/index.ts";
import type { JobReplay, StepArgs, StepKind, StepRequest } from "../lib/job-protocol.ts";
import { allowsRepo, issueRepo } from "../lib/repos.ts";
import type { RemoteChannel } from "./channel.ts";
import { BUILD_POLL_MS, BUILD_WAIT_MS } from "./deliveries.ts";
import type { RouterStore } from "./handle.ts";
import { acceptOldCheck, answerFromOld, jobSecrets, type OldProgress } from "./saved-jobs.ts";
import { LOST_AFTER_MS, replyTtl, signTicket, signTokenTicket, type Run, type RunReport } from "./run.ts";

export type { JobIssue };
export type JobFile = { path: string; mode: "100644" | "100755"; content: string | null };
export type JobVerdict = { verdict: string; summary: string; /** The text that the step's `notes` asked for. */ notes?: string };
export type JobCommandResult = { code: number | null; stdout: string; stderr: string };
export type Base = { branch: string; sha: string };
export type Candidate = { head: string; pull: number; base: string };

export type JobAction =
  | { kind: "base" }
  | {
    kind: "checks"; head: string; names: string[];
    /** The pull request of `head`. With it, the answer says if a conflict can keep the checks from starting. */
    pull?: number;
  }
  | {
    kind: "publish"; base: Base; branch: string; issue: JobIssue; summary: string; title?: string; body?: string;
    previous?: Candidate; files: JobFile[]; date: string;
  }
  | { kind: "merge"; base: Base; branch: string; candidate: Candidate }
  /** Merges `base`, a newer commit of the default branch, into the pull request. */
  | { kind: "update"; base: Base; branch: string; candidate: Candidate }
  /** Closes the job's pull request, unless it was merged or someone pushed to it after `candidate`. */
  | { kind: "close"; branch: string; candidate: Candidate }
  | {
    kind: "issue"; to: string; marker: string; title: string; /** Untrusted markdown. */ text: string;
    /** The job's issue, and the pull request that it made. */
    issue: number; pull?: number;
    /** When the job asked for it, in ms since the epoch. A retry looks for an issue from after it. */
    since: number;
  }
  | { kind: "notice"; issue: number; update?: true; pullRequest?: true; marker: string; text: string };

export type JobResponse =
  | { kind: "base"; base: Base }
  | { kind: "checks"; pending: string[]; failed: string[]; conflict?: true }
  /** The base of an `update` can't be merged without a decision about its conflicts. */
  | { kind: "conflict" }
  | { kind: "published"; candidate: Candidate }
  | { kind: "created"; issue: CreatedIssue }
  | { kind: "merged" | "notified" | "closed" }
  | { kind: "blocked"; reason: string };

/** What the runner needs for a step of a job. It runs `command`, or else the run's agent. */
export type JobRun = {
  /** The last interrupted attempt and the original run whose checkout path the CLI knows. */
  resume?: { run: string; origin: string; sessionId?: string };
  name: string;
  secrets: string[];
  issue: JobIssue;
  base: Base;
  candidate?: Candidate;
  command?: { script: string; env?: Record<string, string> };
  /** Whether the agent changes the code. Otherwise it chooses one of `verdicts`. */
  edit?: boolean;
  verdicts?: string[];
  context?: Record<string, unknown>;
  /** What the agent writes in its reply's `notes`. */
  notes?: string;
};

export type JobSignal =
  | { kind: "claim" | "heartbeat" }
  | { kind: "lost" }
  | { kind: "finish"; report?: RunReport; text: string };

/**
 * Pauses or resumes the jobs of an issue, or of the whole repo without `issue`. With `job`, only the jobs of that name.
 * A pause also applies to jobs that are queued later. The pause of an issue and the pause of its repo are independent.
 */
export type PauseRequest = {
  paused: boolean;
  issue?: number;
  job?: string;
  /** The ID of the event that asked for it. The queue ignores an event that it has seen. */
  delivery?: string;
  /** When the event happened. The queue ignores an event that is older than the last one, since events can arrive in any order. */
  at?: number;
};

/** A job that a `PauseRequest` applied to. */
export type PausedJob = {
  issue: number;
  name: string;
  /** Whether the job is paused now. After a resume, the other level can still pause it. */
  paused: boolean;
  /** The agents and commands that a runner has started and not finished. Their results are saved. */
  running: string[];
  /** The locks that the job keeps while it's paused. */
  locks: string[];
};

export type JobQueue = {
  /** When jobs can use this runtime's account again, in milliseconds since the epoch. */
  usage(runtime: string): Promise<number>;
  enqueue(job: NewJob): Promise<boolean>;
  signal(repo: string, run: string, event: JobSignal): Promise<boolean>;
  /** Resolves to the jobs that it applied to, or to `undefined` for an event that it ignores. */
  pause(repo: string, request: PauseRequest): Promise<PausedJob[] | undefined>;
  /** Stops the jobs of an issue with the name `job`, if they have a durable workflow. Resolves to their IDs. */
  stop?(repo: string, request: { issue: number; job: string; by: string }): Promise<string[]>;
};

type ContainerSettings = Partial<Pick<OutpostConfig["containers"][string], "files" | "runTimeoutMs" | "idleTimeoutMs">>;

export type JobRequest = {
  repo: string;
  connection: string;
  origin: string;
  issue: JobIssue;
  name: string;
  action: string;
  delivery: string;
  agents: OutpostConfig["agents"];
  container: { id: string } & ContainerSettings;
  /** The containers that the job's steps can ask for, by their IDs. A job from version 0.22 or earlier has only `container`. */
  containers?: Record<string, ContainerSettings>;
  /** The outpost secrets that the job's steps can ask for. */
  secrets: string[];
  /** Whether the job's workflow runs on Durable. */
  durable?: true;
  /** How long the job may work, if its outpost says so. */
  timeoutMs?: number;
};

/**
 * What the router gives the queue. For some minutes after the hub's upgrade, the queue can still run version 0.14. It
 * saves all fields as they are, and can run the job if it's declared with nodes, which are in `workflow`.
 */
export type NewJob = JobRequest & { program: Program; workflow?: JobEntry };

/**
 * The pauses of a queued job that the queue hasn't applied to the job yet. The queue saves them with the pause or resume
 * that a person asked for, so that a crash, or a resume soon after a pause, can't lose one.
 */
export type JobPauses = { /** When the current pause began. */ since?: number; ended: { from: number; to: number }[] };

export type Attempt = {
  resume?: JobRun["resume"];
  /** The earliest time to dispatch after a usage limit, even if a person resumes the job. */
  until?: number;
  id: string;
  since: number;
  /** How long the job was paused while the attempt waited to be sent. */
  paused?: number;
  sent?: boolean;
  building?: boolean;
  /** Whether it waits for a newer Worker. */
  outdated?: boolean;
  retries: number;
  /** Whether a runner claimed an earlier attempt of the step. */
  ran?: boolean;
};
export type JobWatch = {
  at: number;
  runtime?: string;
  claimed?: boolean;
  end?: Extract<JobSignal, { kind: "finish" | "lost" }> | { kind: "deferred"; until: number };
};

// Allow an hour of clock skew on a weekly limit. A bad date would otherwise block every repo on the hub.
const MAX_USAGE_WAIT_MS = (7 * 24 + 1) * 60 * 60_000;

/** Uses the time the report arrived, so replaying a report after a crash never extends the wait. */
export const usageUntil = ({ end, at }: JobWatch) => {
  if (end?.kind === "deferred") return end.until;
  if (end?.kind !== "finish" || !end.report?.usageLimit || end.report.job || end.report.command) return;
  const { resetsAt } = end.report.usageLimit;
  return resetsAt && Number.isSafeInteger(resetsAt) && resetsAt > at && resetsAt <= at + MAX_USAGE_WAIT_MS
    ? resetsAt : at + 30 * 60_000;
};

/** The commit that a step works on. */
type Target = { base: Base; candidate?: Candidate; branch?: string };

/** The hub's own record of what a step made. The workflow only gets a part of it, and refers to it by the step's number. */
type StepOutcomes = {
  base: Base;
  edit: Target & { summary: string; notes?: string; paths: string[]; date: string; /** Deleted once they're published. */ files?: JobFile[] };
  review: JobVerdict & { commit: string };
  exec: JobCommandResult & { commit: string };
  publish: { base: Base; candidate: Candidate; branch: string };
  checks: { commit: string; passed: string[]; failed: string[]; pending: string[] };
  merge: boolean;
  comment: null;
  issue: CreatedIssue;
  lock: null;
  unlock: null;
};

export type JobStep = { [K in StepKind]: {
  kind: K;
  args: StepArgs[K];
  since: number;
  /** How long the job was paused during the step. The step's time limit doesn't count it. */
  paused?: number;
  /** Whether the hub may have posted the comment or the issue. It's saved before the hub posts it. Version 0.15.0 didn't save it. */
  begun?: boolean;
  outcome?: StepOutcomes[K];
  error?: string;
  attempt?: Attempt;
  /** Errors in a row, and when to try again. */
  errors?: number;
  wake?: number;
} }[StepKind];

export type JobState = JobRequest & {
  /** Identifies the job in the names of its branches and in its comments. */
  branch: string;
  started: number;
  steps: JobStep[];
  /** The steps that ended, in order, and when. A replay gives them to the workflow in the same order. */
  ended: { step: number; at: number }[];
  /** How many of the `ended` steps the last replay had. */
  replayed?: number;
  outcome?: string;
  /** What a job from version 0.14 did before the hub's upgrade, and the comments that it still had to post. */
  old?: OldProgress;
  /** The wait already announced on this issue for each account. */
  announced?: Record<string, number>;
  notices?: { issue: number; marker: string; text: string }[];
  errors: number;
  /** When the queue advances the job again, unless something happens first. */
  wake?: number;
  /** When the job was paused, if it's paused now. */
  paused?: number;
  /** Whether the job was paused before it did any work. It then takes the outpost's current config before it goes on. */
  stale?: boolean;
  /** When the job asked for each lock, if a pause deleted the steps that asked. The job gets the same place in line. */
  lockPlaces?: Record<string, number>;
};

/** More steps than any useful workflow takes. It stops a workflow that never ends. */
const MAX_STEPS = 500;
const MAX_ERRORS = 6;
/** The longest `notes` of an agent, which fit in a GitHub issue. */
export const MAX_NOTES = 30_000;
/** How often a job that waits for a lock checks that it's still configured. */
const LOCK_POLL_MS = 5 * 60_000;
const CHECKS_WAIT_MS = 2 * 60 * 60_000;

/** The part of the outpost's config that a job keeps from when it's queued. */
export const jobConfig = (entry: JobEntry, { agents, containers }: OutpostConfig): Pick<JobRequest, "agents" | "secrets" | "container" | "containers" | "durable" | "timeoutMs"> => {
  const settings = Object.fromEntries(Object.entries(containers).map(([id, { files, runTimeoutMs, idleTimeoutMs }]) => [id, { files, runTimeoutMs, idleTimeoutMs }]));
  return { ...(entry.durable && { durable: true as const }), ...(entry.timeoutMs && { timeoutMs: entry.timeoutMs }), agents, secrets: jobSecrets(entry), container: { id: entry.container, ...settings[entry.container] }, containers: settings };
};

export const startJob = (request: JobRequest, now = Date.now()): JobState => ({
  ...request,
  branch: `factory/job-${request.issue.number}-${crypto.randomUUID()}`,
  started: now,
  steps: [],
  ended: [],
  errors: 0,
});

const isOpen = (step: JobStep) => step.outcome === undefined && step.error === undefined;

/** The attempts whose runners can still report to the job. */
export const jobAttempts = (job: JobState): Attempt[] =>
  job.outcome ? [] : [
    ...job.steps.flatMap((step) => isOpen(step) && step.attempt ? [step.attempt] : []),
    ...Object.values(job.old?.attempts ?? {}),
  ];

/** Whether a runner may have the attempt. A run that was sent can still wait for a container. */
const isOut = (attempt: Attempt, watch: JobWatch | undefined) => Boolean(attempt.sent || watch?.claimed || watch?.end);

/** Whether a runner claimed this attempt, or an earlier one of its step. Version 0.15.0 saved only the number of retries. */
const hasRun = ({ ran, retries }: Attempt, watch: JobWatch | undefined) => Boolean(watch?.claimed) || (ran ?? retries > 0);

/**
 * Whether the job did something that can't be dropped. Reading the default branch and getting a lock don't count, and
 * neither does a run that no runner has claimed.
 */
export const hasStarted = (job: JobState, watches: Map<string, JobWatch>) =>
  Boolean(job.old || job.notices) || job.steps.some((step) => {
    if (step.kind === "base" || step.kind === "lock" || step.kind === "unlock") return false;
    if ((step.kind === "comment" || step.kind === "issue") && isOpen(step)) return step.begun !== false;
    // The other steps without an attempt either ended, or need a change that an agent made.
    if (!step.attempt) return true;
    return hasRun(step.attempt, watches.get(step.attempt.id));
  });

/**
 * Pauses a job. A job that hasn't started any work goes back to its beginning, which releases its locks. A run that no
 * runner has claimed gets a new ID. The queue must save the job and forget the attempts that it lost in the same
 * transaction as it read `watches`, so that a runner can't claim one of them.
 */
const holdJob = (job: JobState, watches: Map<string, JobWatch>, from: number) => {
  if (!hasStarted(job, watches)) {
    for (const step of job.steps) if (step.kind === "lock") (job.lockPlaces ??= {})[step.args.name] ??= step.since;
    job.steps = [];
    job.ended = [];
    delete job.replayed;
    job.stale = true;
  }
  for (const step of job.steps) {
    const watch = step.attempt && watches.get(step.attempt.id);
    if (!step.attempt || watch?.claimed || watch?.end) continue;
    const { sent, ...waiting } = step.attempt;
    step.attempt = { ...waiting, id: crypto.randomUUID(), ...(sent && { since: from }) };
  }
  job.paused = from;
  job.wake = from;
  job.errors = 0;
};

/** Resumes a job, and gives its open steps the paused time back. */
const resumeJob = (job: JobState, to: number) => {
  for (const step of job.steps.filter(isOpen)) {
    const timed = step.attempt ?? step;
    timed.paused = (timed.paused ?? 0) + Math.max(0, to - Math.max(job.paused ?? to, timed.since));
    delete step.wake;
  }
  delete job.paused;
  delete job.wake;
};

/** Applies the saved pauses to the job. The queue saves the job and drops the ended pauses in the same transaction. */
export const applyPauses = (job: JobState, { since, ended }: JobPauses, watches: Map<string, JobWatch>) => {
  for (const { from, to } of ended) {
    if (job.paused === undefined) holdJob(job, watches, from);
    resumeJob(job, to);
  }
  if (since !== undefined && job.paused === undefined) holdJob(job, watches, since);
};

/** The agents and commands of the job that are running, and the locks that it keeps during a pause. */
export const jobActivity = (job: JobState, watches: Map<string, JobWatch>) => {
  const released = new Set(job.steps.flatMap((step) => step.kind === "unlock" ? [step.args.lock] : []));
  return {
    running: job.steps.flatMap((step) => {
      const watch = step.attempt && watches.get(step.attempt.id);
      return "name" in step.args && watch?.claimed && !watch.end ? [step.args.name] : [];
    }),
    locks: !hasStarted(job, watches) ? [] : job.steps.flatMap((step, index) => step.kind === "lock" && step.outcome !== undefined && !released.has(index) ? [step.args.name] : []),
  };
};

const end = (job: JobState, step: JobStep, now: number, result: { outcome: unknown } | { error: string }) => {
  Object.assign(step, result);
  delete step.attempt;
  delete step.errors;
  delete step.wake;
  delete step.paused;
  job.ended.push({ step: job.steps.indexOf(step), at: now });
};

/**
 * Gives free locks to the jobs that wait for them, in the order that they asked. `jobs` are all of the queue's jobs in
 * their order. The locks that a job has follow from its saved steps, so a crash can't leave a lock without an owner.
 */
export const grantLocks = (jobs: JobState[], now = Date.now()) => {
  // A job that ran before the hub's upgrade gets its locks back before any other job.
  if (jobs.some((job) => job.old && !job.outcome && !job.steps.length)) return;
  const locks = new Map<string, { owners: number[]; waiting: { job: JobState; step: Extract<JobStep, { kind: "lock" }> }[] }>();
  for (const job of jobs) {
    if (job.outcome) continue;
    const released = new Set(job.steps.flatMap((step) => step.kind === "unlock" ? [step.args.lock] : []));
    for (const [index, step] of job.steps.entries()) {
      if (step.kind !== "lock" || step.error !== undefined || released.has(index)) continue;
      const lock = locks.get(step.args.name) ?? { owners: [], waiting: [] };
      locks.set(step.args.name, lock);
      // A paused job doesn't get a lock, and doesn't hold up the jobs behind it. It keeps the locks that it has.
      if (!isOpen(step)) lock.owners.push(step.args.limit);
      else if (job.paused === undefined) lock.waiting.push({ job, step });
    }
  }
  for (const { owners, waiting } of locks.values()) {
    // The sort is stable, so jobs that asked at the same time keep the queue's order.
    for (const { job, step } of waiting.sort((a, b) => a.step.since - b.step.since)) {
      // A job never overtakes an earlier one that can't have the lock yet.
      if (owners.length >= Math.min(...owners, step.args.limit)) break;
      owners.push(step.args.limit);
      end(job, step, now, { outcome: null });
    }
  }
};

/** Whether the job has something to do now. */
export const isDue = (job: JobState, watches: Map<string, JobWatch>, now: number) => {
  const reported = jobAttempts(job).some(({ id }) => watches.get(id)?.end);
  if (job.paused !== undefined && !job.outcome) return reported || (job.wake ?? Infinity) <= now;
  if ((job.wake ?? 0) <= now) return true;
  // After an error, a job waits for its next try, whatever else happens.
  return !job.errors && !job.outcome && (job.replayed !== job.ended.length || reported);
};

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

/** A mistake in the workflow, or a refusal, which another try can't fix. The workflow gets it as the step's error. */
export class StepError extends Error {}

const outcomeOf = <K extends StepKind>(job: JobState, step: number, ...kinds: K[]): StepOutcomes[K] => {
  const found = job.steps[step];
  if (!found || !(kinds as string[]).includes(found.kind) || isOpen(found) || found.error !== undefined) {
    throw new StepError(`Step ${step} isn't a finished ${kinds.join(" or ")} step.`);
  }
  return found.outcome as StepOutcomes[K];
};

const targetOf = (job: JobState, step: number): Target => {
  const outcome = outcomeOf(job, step, "base", "publish");
  return "candidate" in outcome ? outcome : { base: outcome };
};

/** What a run works on: the commit in its report must be `revision`. */
const workOf = (job: JobState, step: Extract<JobStep, { kind: "edit" | "review" | "exec" }>) => {
  const target = targetOf(job, step.args.at);
  const base = step.kind === "edit" && step.args.base !== undefined ? outcomeOf(job, step.args.base, "base") : target.base;
  if (base.branch !== target.base.branch) throw new StepError("The default branch changed.");
  return { ...target, base, revision: target.candidate?.head ?? base.sha };
};

/** Keeps long texts usable in later prompts and GitHub comments. */
export const shorten = (text: string, limit = 16_000, what = "summary") => {
  const cut = `\n… (${what} truncated)`;
  return text.length <= limit ? text : text.slice(0, limit - cut.length).replace(/[\uD800-\uDBFF]$/, "") + cut;
};

/** The container that the step runs in, with the settings from when the job was queued. */
const containerOf = (job: JobState, { args: { container: id = job.container.id } }: Extract<JobStep, { kind: "edit" | "review" | "exec" }>) => {
  const settings = id === job.container.id ? job.container : job.containers?.[id];
  return settings && { ...settings, id };
};

const dispatch = async (
  job: JobState, step: Extract<JobStep, { kind: "edit" | "review" | "exec" }>, channel: RemoteChannel, store: RouterStore,
  containers: OutpostConfig["containers"], isPaused: IsPaused,
) => {
  const { connection, origin, repo, issue } = job;
  const container = containerOf(job, step)!;
  const { runtimes } = containers[container.id];
  if (!store.deployer) throw new Error("The hub has no deployer.");
  const { base, candidate } = workOf(job, step);
  const { name, secrets = [] } = step.args;
  const agent = step.kind === "exec" ? undefined : job.agents[step.args.agent];
  if (step.kind !== "exec" && !agent) throw new StepError(`The outpost has no agent ${step.args.agent}.`);
  if (agent && !runtimes.includes(agent.runtime)) {
    throw new StepError(`The container ${container.id} doesn't list the runtime ${agent.runtime}, which ${name} needs.`);
  }
  const { id, resume } = step.attempt!;
  const key = await store.rootKey();
  const expires = Date.now() + replyTtl(container.runTimeoutMs);
  const ticket = { connection, run: id, job: repo, thread: { repo, issue: issue.number }, expires };
  const refresh = { repo, container: container.id, job: true, expires };
  const run: Run = {
    id, repo, trigger: job.name, container: container.id,
    // A command gets only the secrets that it asks for, and no agent's account.
    runtimes: agent ? [agent.runtime] : [],
    files: container.files ?? {}, timeoutMs: container.runTimeoutMs, idleTimeoutMs: container.idleTimeoutMs,
    // The outpost Worker waits for an image with the agent's runtime. A command names any runtime of the container, which
    // it doesn't use, or none if the container has none.
    agent: agent && step.kind !== "exec" ? { ...agent, id: step.args.agent } : { id: name, runtime: runtimes[0] ?? "" },
    conversation: { id: `job-${resume?.origin ?? id}` },
    job: {
      name, secrets, issue, base, candidate, ...(resume && { resume }),
      ...(step.kind === "exec" ? { command: { script: step.args.command, env: step.args.env } } : { context: step.args.context }),
      ...(step.kind !== "exec" && step.args.notes && { notes: step.args.notes }),
      ...(step.kind === "edit" && { edit: true }),
      ...(step.kind === "review" && { verdicts: step.args.verdicts }),
    },
    cloneToken: await channel.token(repo, { contents: "read" }), tokens: [],
    reply: { url: `${origin}/relay`, ticket, signature: await signTicket(key, ticket), heartbeat: `${origin}/heartbeat` },
    refresh: { url: `${origin}/tokens`, ticket: refresh, signature: await signTokenTicket(key, refresh) },
  };
  // Minting the tokens takes time, in which a person can pause the job.
  if (await isPaused()) return "paused";
  return store.deployer.run(run);
};

/** Turns a runner's report into the step's outcome. */
const accept = (job: JobState, step: Extract<JobStep, { kind: "edit" | "review" | "exec" }>, report: RunReport, now: number): JobStep["outcome"] => {
  const { name } = step.args;
  const { revision, ...target } = workOf(job, step);
  const invalid = new StepError(`${name} returned an invalid result for ${revision}.`);
  if (report.commit !== revision) throw invalid;
  if (step.kind === "exec") {
    const { command } = report;
    if (!command && job.old && report.job) return acceptOldCheck(job, name, report.job, revision);
    if (!command || typeof command.stdout !== "string" || typeof command.stderr !== "string") throw invalid;
    return { ...command, commit: revision };
  }
  const verdict = report.job;
  if (typeof verdict?.verdict !== "string" || typeof verdict.summary !== "string" || !verdict.summary.trim()) throw invalid;
  const summary = shorten(verdict.summary);
  if (verdict.verdict === "blocked") throw new StepError(`${name} was blocked on run ${step.attempt!.id}. ${summary}`);
  const notes = step.args.notes && typeof verdict.notes === "string" ? { notes: shorten(verdict.notes.trim(), MAX_NOTES, "notes") } : {};
  if (step.kind === "review") {
    if (!step.args.verdicts.includes(verdict.verdict)) throw invalid;
    return { verdict: verdict.verdict, summary, ...notes, commit: revision };
  }
  if (verdict.verdict !== "approved" || !report.files?.length) throw new StepError(`${name} supplied no changes. ${summary}`);
  const paths = report.files.map(({ path }) => path);
  return { ...target, summary, ...notes, paths, files: report.files, date: new Date(now).toISOString() };
};

type Act = (action: JobAction) => Promise<JobResponse>;

const readBase = async (act: Act) => {
  const result = await act({ kind: "base" });
  if (result.kind !== "base") throw new Error("The hub couldn't read the default branch.");
  return result.base;
};

const isReported = (watch: JobWatch | undefined): watch is JobWatch & { end: Extract<JobSignal, { kind: "finish" }> } =>
  watch?.end?.kind === "finish" && Boolean(watch.end.report?.job || watch.end.report?.command);

/** Splits a text into parts that fit in a GitHub comment. */
export const splitComment = (text: string) => {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    const limit = start + 60_000;
    let stop = text.length <= limit ? text.length : text.lastIndexOf("\n", limit);
    if (stop <= start) stop = limit;
    if (stop < text.length && /[\uD800-\uDBFF]/.test(text[stop - 1])) stop--;
    parts.push(text.slice(start, stop));
    start = stop;
  }
  return parts;
};

const notify = async (act: Act, notice: Omit<Extract<JobAction, { kind: "notice" }>, "kind">) => {
  const result = await act({ kind: "notice", ...notice });
  if (result.kind !== "notified") throw new Error("The job could not post its comment.");
};

/** Posts a text as one or more comments. A retry finds the comments that it already posted by their markers. */
const post = async (act: Act, thread: { issue: number; pullRequest?: true }, marker: string, text: string) => {
  for (const [index, part] of splitComment(text).entries()) {
    await notify(act, { ...thread, marker: index ? `${marker}:${index}` : marker, text: part });
  }
};

/** Whether the step's outcome is positive for exactly the commit `head`. */
const approves = (job: JobState, step: number, head: string) => {
  const outcome = outcomeOf(job, step, "review", "exec", "checks");
  if (outcome.commit !== head) return false;
  if ("verdict" in outcome) return outcome.verdict === "approved";
  if ("code" in outcome) return outcome.code === 0;
  return outcome.passed.length > 0 && !outcome.failed.length && !outcome.pending.length;
};

/**
 * Reads how the runner of a step's attempt is doing. Returns the step's outcome, or when the runner counts as lost.
 * Returns "replaced" when the step needs another attempt, and `undefined` if no runner has the attempt.
 */
const settle = (
  job: JobState, step: Extract<JobStep, { kind: "edit" | "review" | "exec" }>, watches: Map<string, JobWatch>, now: number,
): number | "replaced" | { outcome: unknown } | undefined => {
  const { name } = step.args;
  const current = step.attempt!;
  const watch = watches.get(current.id);
  if (!isOut(current, watch)) return undefined;
  if (isReported(watch)) return { outcome: accept(job, step, watch.end.report!, now) };
  const until = watch && step.kind !== "exec" ? usageUntil(watch) : undefined;
  if (until) {
    const report = watch?.end?.kind === "finish" ? watch.end.report : undefined;
    const resume = report
      ? { run: current.id, origin: current.resume?.origin ?? current.id, sessionId: report.sessionId }
      : current.resume;
    step.attempt = { id: crypto.randomUUID(), since: now, retries: current.retries, ran: hasRun(current, watch), until, resume };
    return "replaced";
  }
  const expiry = Math.max(watch?.at ?? 0, current.since) + LOST_AFTER_MS;
  // A crash can lose when the run was sent. The router refuses its heartbeats once its ticket expires.
  const expired = current.sent && now >= current.since + replyTtl(containerOf(job, step)?.runTimeoutMs);
  if (!watch?.end && now < expiry && !expired) return expiry;
  if (current.retries >= 3) {
    const error = watch?.end?.kind === "finish" ? watch.end.text : "The runner stopped responding.";
    throw new StepError(`${name} exhausted its retries on run ${current.id}. ${error.slice(0, 1000)}`);
  }
  const stopped = watch?.end?.kind === "finish" && watch.end.report?.timedOut ? watch.end.report : undefined;
  const resume = stopped
    ? { run: current.id, origin: current.resume?.origin ?? current.id, sessionId: stopped.sessionId }
    : current.resume;
  step.attempt = { id: crypto.randomUUID(), since: now, retries: current.retries + 1, ran: hasRun(current, watch), resume };
  return "replaced";
};

/** Parallel steps on the same account share the comment. The marker also survives a crash before the next checkpoint. */
const announceWait = async (job: JobState, runtime: string, until: number, act: Act, now: number) => {
  if (job.announced?.[runtime] === until) return until;
  (job.announced ??= {})[runtime] = until;
  try {
    await notify(act, {
      issue: job.issue.number, marker: `${job.branch}:usage:${runtime}`, update: true,
      text: `Job **${job.name}** is waiting because the \`${runtime}\` account reached its usage limit. Factory will try again at ${new Date(until).toISOString()}.`,
    });
    return until;
  } catch {
    // A locked issue must not cost the agent a retry.
    delete job.announced[runtime];
    return Math.min(until, now + 5 * 60_000);
  }
};

/** Runs an agent or a command. Resolves to the time of the next try, or to the outcome. */
const attempt = async (
  job: JobState, step: Extract<JobStep, { kind: "edit" | "review" | "exec" }>, watches: Map<string, JobWatch>,
  channel: RemoteChannel, store: RouterStore, containers: OutpostConfig["containers"], now: number, isPaused: IsPaused,
): Promise<number | { outcome: unknown }> => {
  const container = step.args.container ?? job.container.id;
  const current = step.attempt!;
  const watch = watches.get(current.id);
  const runtime = step.kind !== "exec" && job.agents[step.args.agent]?.runtime;
  if (runtime && !isOut(current, watch)) {
    const until = Math.max(current.until ?? 0, await store.jobs?.usage(runtime) ?? 0);
    if (until > now) {
      current.until = until;
      return announceWait(job, runtime, until, (action) => channel.job!(job.repo, action), now);
    }
    if (current.until) {
      current.since = now;
      delete current.until;
      delete current.paused;
    }
  }
  // A crash after the dispatch can leave `building` on an attempt that a runner has.
  if (current.building && !watch?.claimed && now - current.since - (current.paused ?? 0) >= BUILD_WAIT_MS) {
    throw new StepError(current.outdated
      ? `The Worker of container ${container} is from an older version of Factory. Deploy the outpost again.`
      : `The image for ${container} did not finish building.`);
  }
  const settled = settle(job, step, watches, now);
  // The queue saves the new ID before the next call dispatches it.
  if (settled !== undefined) return settled === "replaced" ? now : settled;
  if (current.building && store.deploys) {
    const build = await store.deploys.build(job.repo, container);
    // An outdated Worker works, whatever became of the builds before the one that replaces it.
    const relevant = build && (!current.outdated || Date.parse(build.at) >= current.since);
    if (relevant && (build.state === "failure" || build.state === "cancelled")) {
      throw new StepError(`The build for ${container} failed. ${build.url ?? ""}`);
    }
    if (build?.state === "queued" || build?.state === "in_progress") return now + BUILD_POLL_MS;
  }
  const result = await dispatch(job, step, channel, store, containers, isPaused);
  if (result === "paused") return now;
  if (result !== "queued") {
    current.building = true;
    current.outdated = result === "outdated";
    return now + BUILD_POLL_MS;
  }
  current.sent = true;
  delete current.building;
  delete current.outdated;
  delete current.paused;
  current.since = now;
  return now + LOST_AFTER_MS;
};

/** Does the hub's part of a step. Resolves to the time of the next try, or to the outcome. */
const perform = async (
  job: JobState, step: JobStep, act: Act, watches: Map<string, JobWatch>, channel: RemoteChannel, store: RouterStore,
  containers: OutpostConfig["containers"], now: number, isPaused: IsPaused,
): Promise<number | { outcome: unknown }> => {
  const index = job.steps.indexOf(step);
  switch (step.kind) {
    case "edit":
    case "review":
    case "exec":
      return attempt(job, step, watches, channel, store, containers, now, isPaused);
    case "base":
      return { outcome: await readBase(act) };
    case "publish": {
      const { files, base, candidate: previous, date, summary, ...change } = outcomeOf(job, step.args.change, "edit");
      if (!files) throw new StepError("The change is already published.");
      const { title, body } = step.args;
      const branch = change.branch ?? `${job.branch}-${index}`;
      const result = await act({
        kind: "publish", issue: job.issue, branch, base, previous, files, date, summary, ...(title && { title }), ...(body && { body }),
      });
      if (result.kind === "blocked") throw new StepError(result.reason);
      if (result.kind !== "published") throw new Error("The hub couldn't publish the changes.");
      delete outcomeOf(job, step.args.change, "edit").files;
      return { outcome: { base, candidate: result.candidate, branch } };
    }
    case "checks": {
      const { candidate, base } = outcomeOf(job, step.args.pull, "publish");
      const { names } = step.args;
      const result = await act({ kind: "checks", head: candidate.head, names });
      if (result.kind !== "checks") throw new Error("The hub couldn't read CI results.");
      const { pending, failed } = result;
      if (pending.length) {
        // A conflict with the default branch can prevent pull_request checks from starting at all.
        const latest = await readBase(act);
        if (latest.sha === base.sha && latest.branch === base.branch) {
          if (now - step.since - (step.paused ?? 0) < CHECKS_WAIT_MS) return now + 30_000;
          throw new StepError(`Timed out waiting for ${pending.join(", ")} on ${candidate.head}.`);
        }
      }
      const passed = names.filter((name) => !pending.includes(name) && !failed.includes(name));
      return { outcome: { commit: candidate.head, passed, failed, pending } };
    }
    case "merge": {
      const { candidate, base, branch } = outcomeOf(job, step.args.pull, "publish");
      const { approvals } = step.args;
      if (!approvals.length || !approvals.every((approval) => approves(job, approval, candidate.head))) {
        throw new StepError(`The merge of #${candidate.pull} needs approvals of ${candidate.head}.`);
      }
      const result = await act({ kind: "merge", branch, base, candidate });
      if (result.kind === "blocked") throw new StepError(result.reason);
      if (result.kind !== "merged" && result.kind !== "base") throw new Error("The hub couldn't merge the approved changes.");
      return { outcome: result.kind === "merged" };
    }
    case "comment": {
      if (step.begun === false) {
        step.begun = true;
        return now;
      }
      const pull = step.args.on === undefined ? undefined : outcomeOf(job, step.args.on, "publish").candidate.pull;
      const thread = pull === undefined ? { issue: job.issue.number } : { issue: pull, pullRequest: true as const };
      await post(act, thread, `${job.branch}:${index}`, step.args.text);
      return { outcome: null };
    }
    case "issue": {
      if (step.begun === false) {
        step.begun = true;
        return now;
      }
      const { repo, title, body, on } = step.args;
      if (![repo, title, body].every((text) => typeof text === "string" && text.trim())) throw new StepError("An issue needs a repo, a title and a body.");
      // Read the current config, so that a repo which someone removed from it gets no more issues.
      const declared = (await store.outpost(job.repo))?.jobs?.[job.name]?.issueRepos ?? [];
      if (!declared.some((name) => name.toLowerCase() === repo.toLowerCase())) {
        throw new StepError(`Add ${repo} to the issueRepos of job ${job.name}, so that it can create issues there.`);
      }
      const to = issueRepo(store.config.codeHost?.issueRepos, job.repo, repo);
      if (!to) throw new StepError(`The hub doesn't let ${job.repo} create issues in ${repo}. Add it to the issueRepos of the hub's code host.`);
      const pull = on === undefined ? undefined : outcomeOf(job, on, "publish").candidate.pull;
      const result = await act({
        kind: "issue", to, marker: `${job.branch}:${index}`, title, text: body, issue: job.issue.number, ...(pull && { pull }), since: step.since,
      });
      if (result.kind === "blocked") throw new StepError(result.reason);
      if (result.kind !== "created") throw new Error("The hub couldn't create the issue.");
      return { outcome: result.issue };
    }
    case "lock":
      // The queue grants locks, since it knows all jobs.
      return now + LOCK_POLL_MS;
    case "unlock":
      return { outcome: null };
  }
};

/** The part of a step's outcome that the workflow gets. */
const valueOf = (step: JobStep, number: number): unknown => {
  switch (step.kind) {
    case "edit": return { step: number, summary: step.outcome!.summary, notes: step.outcome!.notes, files: step.outcome!.paths };
    case "publish": {
      const { candidate } = step.outcome!;
      return { step: number, number: candidate.pull, head: candidate.head, base: candidate.base };
    }
    case "merge":
    case "issue": return step.outcome;
    case "base":
    case "review":
    case "exec":
    case "checks": return { ...step.outcome!, step: number };
    default: return undefined;
  }
};

const replayInput = (job: JobState): JobReplay => ({
  job: job.name, repo: job.repo, issue: job.issue, started: job.started,
  results: job.ended.map(({ step: number, at }) => {
    const step = job.steps[number];
    return step.error === undefined ? { step: number, at, value: valueOf(step, number) } : { step: number, at, error: step.error };
  }),
});

/** A new label starts another job for the issue, unless this one merged a pull request. */
export const hasMerged = (job: JobState) => job.steps.some((step) => step.kind === "merge" && step.outcome === true);

const finish = (job: JobState, text?: string) => {
  job.outcome = `Job **${job.name}** finished.${text ? ` ${text}` : ""}`;
};

const stop = (job: JobState, reason: string) => {
  const pull = job.steps.flatMap((step) => step.kind === "publish" && step.outcome ? [step.outcome.candidate.pull] : []).at(-1);
  job.outcome = `Job **${job.name}** stopped${pull ? ` on #${pull}` : ""}. ${reason}`;
};

/** A new step's error if the workflow can't ask for it. */
const problem = (job: JobState, step: JobStep) => {
  if (step.kind === "edit" || step.kind === "review" || step.kind === "exec") {
    const missing = step.args.secrets?.filter((secret) => !job.secrets.includes(secret));
    if (missing?.length) return `Add ${missing.join(", ")} to the secrets of job ${job.name}, so that ${step.args.name} can use them.`;
    if (!containerOf(job, step)) return `The outpost had no container ${step.args.container} when the job was queued, and ${step.args.name} needs it.`;
  }
  if (step.kind === "lock") {
    const { name, limit } = step.args;
    if (!Number.isInteger(limit) || limit < 1) return `The limit of lock ${name} must be a positive integer.`;
    const released = new Set(job.steps.flatMap((s) => s.kind === "unlock" ? [s.args.lock] : []));
    if (job.steps.some((s, index) => s !== step && s.kind === "lock" && s.args.name === name && s.error === undefined && !released.has(index))) {
      return `The job already has or waits for the lock ${name}.`;
    }
  }
};

/** Adds the steps that the workflow asked for since the last replay. */
const record = (job: JobState, requests: StepRequest[], now: number) => {
  const same = job.steps.every(({ kind, args }, index) =>
    requests[index]?.kind === kind && JSON.stringify(requests[index].args) === JSON.stringify(args));
  if (!same) {
    return stop(job, "The workflow asked for different steps when it ran again. It must make the same decisions every time, and can only wait for steps.");
  }
  if (requests.length > MAX_STEPS) return stop(job, `The workflow asked for more than ${MAX_STEPS} steps.`);
  for (const request of requests.slice(job.steps.length)) {
    const step = { ...request, since: now, ...((request.kind === "comment" || request.kind === "issue") && { begun: false }) } as JobStep;
    job.steps.push(step);
    const place = step.kind === "lock" ? job.lockPlaces?.[step.args.name] : undefined;
    if (step.kind === "lock" && place !== undefined) {
      step.since = place;
      delete job.lockPlaces![step.args.name];
    }
    const error = problem(job, step);
    const answer = error || !job.old ? undefined : answerFromOld(job, step);
    if (error) end(job, step, now, { error });
    else if (answer) end(job, step, now, answer);
    else if (step.kind === "edit" || step.kind === "review" || step.kind === "exec") {
      step.attempt ??= { id: crypto.randomUUID(), since: now, retries: 0 };
    }
  }
};

/** How long to wait after a number of errors in a row. */
export const retryDelay = (errors: number) => Math.min(300_000, 5000 * 2 ** errors);

/** Saves the results of the paused job's runners. Returns when the next of them counts as lost. */
const collect = (job: JobState, watches: Map<string, JobWatch>, now: number) => {
  let next = Infinity;
  for (const step of job.steps.filter(isOpen)) {
    if (step.kind !== "edit" && step.kind !== "review" && step.kind !== "exec") continue;
    try {
      const settled = settle(job, step, watches, now);
      if (typeof settled === "number") next = Math.min(next, settled);
      else if (typeof settled === "object") end(job, step, now, settled);
    } catch (error) {
      end(job, step, now, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return next;
};

/** Gives a stale job the outpost's current config. Resolves to its new program, which the queue saves. */
export const refreshJob = async (job: JobState, store: RouterStore): Promise<Program | undefined> => {
  // `advanceJob` stops a job that the outpost no longer has.
  if (!(await store.outpost(job.repo))?.jobs?.[job.name] || !store.deployer?.jobSnapshot) {
    delete job.stale;
    return undefined;
  }
  const { program, outpost } = await store.deployer.jobSnapshot(job.repo);
  const saved = outpost.jobs?.[job.name];
  if (!saved) throw new Error(`The outpost that declares job ${job.name} is still being deployed.`);
  if (saved.durable) {
    stop(job, "Its workflow moved to another engine while it was paused. Add the label again to start it there.");
    delete job.stale;
    return undefined;
  }
  Object.assign(job, jobConfig(saved, outpost));
  delete job.stale;
  return program;
};

/** Whether a person has paused the job by now. */
export type IsPaused = () => Promise<boolean>;

/**
 * Advances a saved job by a checkpoint, and returns when to advance it again. A call either replays the workflow, or
 * performs the steps that it asked for. So the queue has saved each step, with the ID of its attempt, before the hub
 * performs it, and has saved a step's outcome before the workflow continues.
 *
 * A paused job only saves the results of its runners, and resolves to `Infinity` if it has none. `isPaused` is asked
 * again before each step, since a person can pause the job after the queue read it.
 */
export const advanceJob = async (
  job: JobState, program: Program, watches: Map<string, JobWatch>, store: RouterStore, now = Date.now(),
  isPaused: IsPaused = async () => false,
): Promise<number | "done"> => {
  if (job.paused !== undefined && !job.outcome) return collect(job, watches, now);
  const { repo, connection, issue } = job;
  const binding = store.config.connections?.[connection]?.channel;
  const channel = binding ? store.channel(binding) : undefined;
  if (!channel?.job) throw new Error(`Missing job channel ${connection}`);
  const act: Act = (action) => channel.job!(repo, action);
  // A job from version 0.14 first asks for its lock again, so that no other job gets it.
  if (job.notices && (job.outcome || job.steps.length)) {
    try {
      for (const notice of job.notices) await notify(act, { ...notice, pullRequest: true });
    } catch (error) {
      // A locked pull request must not stop the job.
      if (job.errors < 2) throw error;
    }
    delete job.notices;
    return now;
  }
  if (job.outcome) {
    await post(act, { issue: issue.number }, job.branch, shorten(job.outcome));
    return "done";
  }
  // Keep the workflow that matched the issue, but honour removal of the job or its access.
  const host = store.config.codeHost;
  const outpost = await store.outpost(repo);
  const current = outpost?.jobs?.[job.name];
  if (!host || connection !== `${host.provider}/${host.connection}` || !allowsRepo(host.allow, repo) ||
      !current || !outpost?.containers[job.container.id]) {
    stop(job, "The repository or workflow is no longer configured.");
    return now;
  }
  const open = job.steps.filter(isOpen);
  const secrets = jobSecrets(current);
  for (const { args } of open) {
    if ("secrets" in args && args.secrets?.some((secret) => !secrets.includes(secret))) {
      stop(job, `The workflow no longer grants the required secrets to ${args.name}.`);
      return now;
    }
    if ("container" in args && args.container && !outpost.containers[args.container]) {
      stop(job, `The outpost no longer has the container ${args.container}, which ${args.name} needs.`);
      return now;
    }
  }
  if (job.replayed !== job.ended.length) {
    if (!store.deployer?.replay) throw new Error("The hub's deployer can't run workflows.");
    if (await isPaused()) return now;
    const replayed = job.ended.length;
    const progress = await store.deployer.replay(program, replayInput(job));
    record(job, progress.steps, now);
    job.replayed = replayed;
    if (job.outcome) return now;
    if (progress.end?.error !== undefined) stop(job, progress.end.error);
    else if (progress.end) finish(job, progress.end.text);
    else if (!job.steps.some(isOpen) && job.ended.length === replayed) stop(job, "The workflow waits for something that isn't a step.");
    return now;
  }
  const wakes = await Promise.all(open.map(async (step) => {
    const ended = step.attempt && watches.get(step.attempt.id)?.end;
    if (step.wake !== undefined && step.wake > now && (step.errors || !ended)) return step.wake;
    if (!(step.attempt && isOut(step.attempt, watches.get(step.attempt.id))) && await isPaused()) return now;
    try {
      const result = await perform(job, step, act, watches, channel, store, outpost.containers, now, isPaused);
      if (typeof result === "number") {
        delete step.errors;
        return (step.wake = result);
      }
      end(job, step, now, result);
    } catch (error) {
      if (error instanceof StepError) {
        end(job, step, now, { error: error.message });
        return now;
      }
      console.error(JSON.stringify({ repo, issue: issue.number, step: step.kind, error: String(error) }));
      step.errors = (step.errors ?? 0) + 1;
      if (step.errors < MAX_ERRORS) return (step.wake = now + retryDelay(step.errors));
      end(job, step, now, { error: `The step ${step.kind} failed after repeated errors. ${String(error).slice(0, 1000)}` });
    }
    return now;
  }));
  return Math.min(...wakes);
};
