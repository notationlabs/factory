import type { StoreClient } from "@notation/durable/runtime";
import type { createLocalSdk } from "@notation/durable";
import { factoryWorkflows, jobWorkflow } from "./factory.ts";
import { githubWorkflows } from "./github.ts";
import type { Outcome, StepRequest } from "./instance.ts";
import type { JobFile, Ports } from "./ports.ts";
import type { PauseRequest } from "../router/index.ts";
import { grant, isPaused, JobRecord, pauseKey, RepoQueue, type Report, Run } from "./stores.ts";

export { type JobFile, type Ports, Refusal, type RunRequest } from "./ports.ts";
export { type JobParams, runId } from "./factory.ts";
export * from "./instance.ts";
export { JobRecord, RepoQueue, type Report, Run } from "./stores.ts";

/** The workflows that a repo's workflow can ask for. A hub adds the ones of each package that it installs. */
export const publicWorkflows = (ports: Ports) => ({ ...factoryWorkflows(ports), ...githubWorkflows(ports) });
export type PublicWorkflows = ReturnType<typeof publicWorkflows>;

/** The workflows that run in the hub, with its credentials. */
export const hubWorkflows = (ports: Ports) => ({ ...publicWorkflows(ports), job: jobWorkflow(ports) });

type Stores = Pick<StoreClient, "store">;

export type Signal =
  | { kind: "claim" | "heartbeat" }
  /**
   * With `unclaimed`, no runner could start, so it changes nothing if one did. With `saved`, the agent was stopped at a
   * time limit, and the next run can go on with its work.
   */
  | { kind: "lost"; reason?: string; unclaimed?: boolean; saved?: { sessionId?: string } }
  | { kind: "finish"; report: Omit<Report, "files"> & { files?: JobFile[] } };

const publicIds = new Set(Object.keys(publicWorkflows({} as Ports)));

/**
 * Starts the step that a job's workflow asks for. `job` is the job whose instance made the call. Its ID is part of the
 * ID of the step, so a job can't get at the step of another one.
 */
export const takeRequest = async (sdk: Pick<ReturnType<typeof createLocalSdk<any>>, "trigger">, job: string, { id, workflowId, params }: StepRequest) => {
  // The ID becomes part of branches, comments and paths. Durable makes a UUID, but the repo's code can send anything.
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id) || !publicIds.has(workflowId)) return;
  await sdk.trigger({ workflowId, executionId: `${job}/${id}`, idempotent: true, params, context: { job, request: id } });
};

/** Saves how a job's workflow ended, which wakes the job. The instance can send anything as `end`. */
export const finishJob = async (stores: Stores, job: string, end: Outcome) => {
  const text = (value: unknown) => typeof value === "string" ? value.slice(0, 60_000) : undefined;
  const saved = "error" in end ? { error: text(end.error) ?? "" } : { result: text(end.result) };
  await stores.store(JobRecord, job).update((draft) => { draft.end ??= saved; });
};

const USAGE_RETRY_MS = 30 * 60_000;

/** Takes what a runner tells the hub about its run. Resolves to whether the runner can go on, which it can't once its job has ended. */
export const signalRun = async (stores: Stores, ports: Ports, id: string, signal: Signal): Promise<boolean> => {
  const run = stores.store(Run, id);
  const { job, repo, runtime, claimed, end } = (await run.get()).state;
  if (!job) return false;
  // A runner sends its report again if it didn't get the answer.
  if (end) return signal.kind === "finish" && end.kind === "finished";
  const queue = (await stores.store(RepoQueue, repo.toLowerCase()).get()).state;
  if (!(job in queue.jobs)) {
    await run.update((draft) => { draft.end ??= { kind: "refused" }; });
    return false;
  }
  if (signal.kind === "claim") {
    if (claimed) return false;
    // The run can have waited for a container for a long time. The job, or its account, may not allow it any more.
    const refused = isPaused(queue, job) || (runtime !== undefined && await ports.usage.until(runtime) > ports.now());
    let accepted = false;
    await run.update((draft) => {
      accepted = !refused && !draft.claimed && !draft.end;
      if (accepted) Object.assign(draft, { claimed: true, at: ports.now() });
      else if (refused) draft.end ??= { kind: "refused" };
    });
    return accepted;
  }
  if (signal.kind === "lost") {
    if (signal.unclaimed && claimed) return false;
    await run.update((draft) => { draft.end ??= { kind: "lost", ...(signal.reason && { reason: signal.reason }), ...(signal.saved && { saved: signal.saved }) }; });
    return true;
  }
  if (signal.kind === "finish") {
    if (!claimed) return false;
    const { files, ...report } = signal.report;
    if (files) await ports.files.save(id, files);
    if (report.usageLimit && runtime) {
      const { resetsAt = 0 } = report.usageLimit;
      // Other jobs on the account must see the limit before this job goes on.
      await ports.usage.limit(runtime, resetsAt > ports.now() ? resetsAt : ports.now() + USAGE_RETRY_MS);
    }
    await run.update((draft) => { draft.end ??= { kind: "finished", report: { ...report, ...(files && { files: files.map(({ path }) => path) }) } }; });
    return true;
  }
  // A run that waits for a container sends heartbeats too.
  await run.update((draft) => { draft.at = ports.now(); });
  return true;
};

/** How many deliveries a repo's queue remembers, to ignore one that arrives again. */
const MAX_SEEN = 100;

/**
 * Pauses or resumes jobs, as `PauseRequest` describes. Resolves to the jobs that it applied to, and to the locks of the
 * repo, or to `undefined` for an event that it ignores.
 */
export const pauseJobs = async (stores: Stores, repo: string, { paused, issue, job: name, delivery, at }: PauseRequest) => {
  const key = pauseKey(issue, name);
  let ignored = false;
  const { state } = await stores.store(RepoQueue, repo.toLowerCase()).update((draft) => {
    const id = `${paused}/${key}/${delivery}`;
    const last = draft.events[key];
    const cleared = draft.events[pauseKey(issue)];
    // GitHub's times are in seconds. If a pause and a resume have the same time, the pause wins, since it can be undone.
    const isOld = at !== undefined && (
      (last && (at < last.at || (at === last.at && last.paused && !paused))) || (cleared && at < cleared.at));
    ignored = Boolean(isOld) || (delivery !== undefined && draft.seen.includes(id));
    if (ignored) return;
    if (delivery !== undefined) draft.seen = [...draft.seen, id].slice(-MAX_SEEN);
    if (at !== undefined) draft.events[key] = { at, paused };
    // An event from before this resume must not pause the jobs again.
    else if (!paused && !name) draft.events[key] = { at: Math.floor(Date.now() / 1000) * 1000, paused };
    if (paused) draft.pauses[key] = true;
    // Without a name, it resumes the jobs that were paused by name too.
    else for (const each of Object.keys(draft.pauses)) if (each === key || (!name && each.startsWith(pauseKey(issue, "")))) delete draft.pauses[each];
    grant(draft);
  });
  if (ignored) return;
  const jobs = Object.entries(state.jobs).filter(([, job]) => (issue === undefined || job.issue === issue) && (!name || job.name === name));
  return { jobs: jobs.map(([job, { issue, name }]) => ({ job, issue, name, paused: isPaused(state, job) })), locks: state.locks };
};

/**
 * Stops the jobs of an issue, or only those with the name `job`, whatever their workflows do. Resolves to their IDs.
 * Their agents and commands have to stop at their next signal. A call to the code host that has already started, such as
 * a merge, can still finish.
 */
export const stopJobs = async (stores: Stores, repo: string, { issue, job: name, by }: { issue: number; job?: string; by: string }) => {
  const { jobs } = (await stores.store(RepoQueue, repo.toLowerCase()).get()).state;
  const stopped = Object.keys(jobs).filter((job) => jobs[job].issue === issue && (!name || jobs[job].name === name));
  for (const job of stopped) await finishJob(stores, job, { error: `${by} stopped it.` });
  return stopped;
};
