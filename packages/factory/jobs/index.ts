import type { StoreClient } from "@notation/durable/runtime";
import type { createLocalSdk } from "@notation/durable";
import { factoryWorkflows, jobWorkflow } from "./factory.ts";
import { githubWorkflows } from "./github.ts";
import type { Outcome, StepRequest } from "./instance.ts";
import type { JobFile, Ports } from "./ports.ts";
import { grant, isPaused, JobRecord, RepoQueue, type Report, Run } from "./stores.ts";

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
  /** With `unclaimed`, no runner could start, so it changes nothing if one did. */
  | { kind: "lost"; reason?: string; unclaimed?: boolean }
  | { kind: "finish"; report: Omit<Report, "files"> & { files?: JobFile[] } };

/**
 * Starts the step that a job's workflow asks for. `job` is the job whose instance made the call. Its ID is part of the
 * ID of the step, so a job can't get at the step of another one.
 */
export const takeRequest = async (sdk: Pick<ReturnType<typeof createLocalSdk<any>>, "trigger">, job: string, { id, workflowId, params }: StepRequest) => {
  // The ID becomes part of branches, comments and paths. Durable makes a UUID, but the repo's code can send anything.
  if (typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)) return;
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
    await run.update((draft) => { draft.end ??= { kind: "lost", ...(signal.reason && { reason: signal.reason }) }; });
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

/**
 * Pauses or resumes the jobs of an issue, or of the whole repo. The two kinds of pauses are independent. Resolves to the
 * jobs that it applied to, and to the locks of the repo.
 */
export const pauseJobs = async (stores: Stores, repo: string, { paused, issue }: { paused: boolean; issue?: number }) => {
  const { state } = await stores.store(RepoQueue, repo.toLowerCase()).update((draft) => {
    if (issue === undefined) draft.paused = paused;
    else draft.pausedIssues = [...draft.pausedIssues.filter((each) => each !== issue), ...(paused ? [issue] : [])];
    grant(draft);
  });
  const jobs = Object.entries(state.jobs).filter(([, number]) => issue === undefined || number === issue);
  return { jobs: jobs.map(([job, number]) => ({ job, issue: number, paused: isPaused(state, job) })), locks: state.locks };
};

/**
 * Stops the jobs of an issue, whatever their workflows do, and resolves to their IDs. Their agents and commands have to
 * stop at their next signal. A call to the code host that has already started, such as a merge, can still finish.
 */
export const stopJobs = async (stores: Stores, repo: string, { issue, by }: { issue: number; by: string }) => {
  const { jobs } = (await stores.store(RepoQueue, repo.toLowerCase()).get()).state;
  const stopped = Object.keys(jobs).filter((job) => jobs[job] === issue);
  for (const job of stopped) await finishJob(stores, job, { error: `${by} stopped it.` });
  return stopped;
};
