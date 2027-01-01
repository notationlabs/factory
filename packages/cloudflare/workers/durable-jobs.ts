import { DurableObject, env as hubEnv, exports } from "cloudflare:workers";
import { createLocalSdk } from "@notation/durable";
import { DispatcherObject, inDispatcher, toService, WorkflowService } from "@notation/durable/cloudflare";
import {
  finishJob, type HubLink, hubWorkflows, instanceWorkflows, type JobParams, JobRecord, type Outcome, pauseJobs, type Ports, publicWorkflows,
  saveAnswer, type Signal, signalRun, type StepRequest, stopJobs, takeRequest,
} from "@notation/factory/jobs";
import type { NewJob, PausedJob } from "@notation/factory/router";
import { sha256 } from "../lib/sha256.ts";

// Each delivery calls its dispatcher through this class. Durable finds it in the exports of the main module.
export { DispatcherConnection } from "@notation/durable/cloudflare";

type Namespace<T> = { getByName(name: string): T; get(id: unknown): T; idFromString(id: string): unknown };
export type JobsEnv = {
  JOB_HUBS: Namespace<JobHub>;
  JOB_INSTANCES: Namespace<JobInstance>;
  JOB_USAGE: Namespace<JobUsage>;
  LOADER: { get(id: string, code: () => unknown): { getEntrypoint(name: string): { durableStartDelivery(request: unknown): Promise<void> } } };
};
/** The hub's access to the code host and the containers. */
export type World = Pick<Ports, "act" | "dispatch" | "files" | "issueRepo">;

let worldOf: (env: any) => World;
/** The main module calls this before anything else. */
export const connectWorld = (connect: (env: any) => World) => { worldOf = connect; };

/** What `ctx` has in workerd, next to what Durable's types say. */
type Context = {
  storage: { deleteAll(): Promise<void>; kv: { get<T>(key: string): T | undefined; put(key: string, value: unknown): void } };
};

/** A workflow's isolate gets this much CPU time for each delivery, in ms. */
const CPU_MS = 1_000;
/** The main module of a workflow's isolate. */
const SANDBOX = "sandbox.js";

/** The object of a repo's jobs. GitHub doesn't tell upper and lower case apart in a repo's name. */
const hubOf = (env: JobsEnv, repo: string) => env.JOB_HUBS.getByName(repo.toLowerCase());
// A new stub for each call, since a stub stays broken after its object restarts.
const jobOf = (env: JobsEnv, repo: string, job: string) => env.JOB_INSTANCES.getByName(JSON.stringify([repo.toLowerCase(), job]));

const portsOf = (env: JobsEnv): Ports => {
  const usage = () => env.JOB_USAGE.getByName("usage");
  return {
    act: (repo, action) => worldOf(env).act(repo, action),
    dispatch: (run) => worldOf(env).dispatch(run),
    files: {
      save: (run, files) => worldOf(env).files.save(run, files), load: (run) => worldOf(env).files.load(run),
      remove: (job) => worldOf(env).files.remove(job),
    },
    issueRepo: (repo, settings, to) => worldOf(env).issueRepo(repo, settings, to),
    jobs: {
      start: (repo, job, params) => jobOf(env, repo, job).start(params, { repo, job }),
      answer: (repo, job, request, outcome) => jobOf(env, repo, job).answer(request, outcome),
      remove: (repo, job) => jobOf(env, repo, job).remove(),
    },
    usage: { until: async (runtime) => usage().until(runtime), limit: async (runtime, until) => usage().limit(runtime, until) },
    now: () => Date.now(),
  };
};

/** The accounts' usage limits, which the queues of all repos share. */
export class JobUsage extends DurableObject<JobsEnv> {
  async until(runtime: string): Promise<number> {
    return await this.ctx.storage.get(runtime) ?? 0;
  }
  async limit(runtime: string, until: number) {
    await this.ctx.storage.put(runtime, Math.max(until, await this.until(runtime)));
  }
}

/** The IDs of the workflows that a repo's workflow can ask the hub for. */
const stepIds = Object.keys(publicWorkflows({} as Ports));

const HubBase = DispatcherObject<any>({ workflows: inDispatcher(hubWorkflows(portsOf(hubEnv as JobsEnv)), { concurrency: 50 }) }) as
  unknown as new (ctx: any, env: JobsEnv) => InstanceType<ReturnType<typeof DispatcherObject>> & { env: JobsEnv };

/** The jobs of a repo, with the hub's records of them. No code of the repo runs here or can call it. */
export class JobHub extends HubBase {
  #ports = portsOf(this.env);
  #sdk = () => createLocalSdk<any>(this.durable.runtime);
  #kv = (this as unknown as { ctx: Context }).ctx.storage.kv;

  /**
   * Starts a job for an issue, unless one with the same name still runs for it. GitHub can send two events at the same
   * time for one issue, such as `opened` and `labeled`. Resolves to the job's ID.
   */
  async enqueueFor(name: string, id: string, params: JobParams, modules: Record<string, string>): Promise<string | undefined> {
    const key = `active/${name}/${params.issue.number}`;
    // GitHub can send an event again. One that came during a job must not start another job after it.
    const ignored = `ignored/${id}`;
    if (this.#kv.get(ignored)) return;
    const active = this.#kv.get<string>(key);
    if (active !== undefined && active !== id) {
      const { end } = (await this.durable.runtime.stores.store(JobRecord, active).get()).state;
      if (!end || this.#kv.get(key) !== active) {
        this.#kv.put(ignored, true);
        return;
      }
    }
    // There is no wait between the last read and this write, so only one of two events gets here.
    this.#kv.put(key, id);
    await this.enqueue(id, params, modules);
    return id;
  }

  /** Starts the job that an event asked for. The same event can arrive again, so the job's ID comes from the event's. */
  async enqueueJob({ delivery, repo, issue, name, agents, secrets, container, connection, origin, program }: NewJob) {
    const id = `${name}-${issue.number}-${(await sha256(delivery)).slice(0, 12)}`;
    const { [program.main]: main, ...modules } = program.modules;
    const params: JobParams = {
      repo, issue: { number: issue.number, title: issue.title, body: issue.body ?? null }, secrets,
      agents: Object.fromEntries(Object.entries(agents).map(([agent, { runtime }]) => [agent, { runtime }])),
      settings: { connection, origin, name, agents, container },
    };
    return await this.enqueueFor(name, id, params, { ...modules, [SANDBOX]: main! }) !== undefined;
  }

  /** Starts a job with the program that its workflow keeps until it ends. */
  async enqueue(job: string, params: JobParams, modules: Record<string, string>) {
    // The same event can arrive again after the job ended. Then its instance is gone, and must not come back.
    if ((await this.durable.runtime.stores.store(JobRecord, job).get()).state.end) return;
    await jobOf(this.env, params.repo, job).install(modules);
    await this.#sdk().trigger({ workflowId: "job", executionId: job, idempotent: true, params, context: { job } });
  }

  signal(run: string, signal: Signal) {
    return signalRun(this.durable.runtime.stores, this.#ports, run, signal);
  }

  async pause(repo: string, request: { paused: boolean; issue?: number }): Promise<PausedJob[]> {
    const { jobs, locks } = await pauseJobs(this.durable.runtime.stores, repo, request);
    return jobs.map(({ job, issue, paused }) => ({
      issue, name: job.split("-").slice(0, -2).join("-"), paused, running: [],
      locks: Object.keys(locks).filter((name) => locks[name].some((entry) => entry.job === job && entry.granted)),
    }));
  }

  stop(repo: string, request: { issue: number; by: string }) {
    return stopJobs(this.durable.runtime.stores, repo, request);
  }

  request(job: string, request: StepRequest) {
    return takeRequest(this.#sdk(), job, request);
  }

  finish(job: string, end: Outcome) {
    return finishJob(this.durable.runtime.stores, job, end);
  }
}

const link: HubLink = {
  request: (repo, job, request) => hubOf(hubEnv as JobsEnv, repo).request(job, request),
  finish: (repo, job, end) => hubOf(hubEnv as JobsEnv, repo).finish(job, end),
};

/**
 * Runs the hub's own workflows of a job's instance. They call the hub, so they don't run in the instance's Durable
 * Object. There, Cloudflare would count each call to the hub as part of a call from the hub, and it limits how deep
 * such a chain can get.
 */
export class InstanceWorkflows extends WorkflowService({ router: instanceWorkflows(link, stepIds) }) {}

/**
 * Runs each delivery of a repo's workflow in a new isolate, which has no network and no binding. It gets only the
 * connection that Durable sends with the delivery. So no state of the repo's code reaches another delivery or job.
 */
const inSandbox = toService<any>((env: JobsEnv, { ctx }) => env.LOADER.get(crypto.randomUUID(), () => ({
  compatibilityDate: "2026-10-12",
  compatibilityFlags: ["nodejs_compat"],
  mainModule: SANDBOX,
  modules: Object.fromEntries(Object.entries((ctx as Context).storage.kv.get<Record<string, string>>("modules")!).map(([name, js]) => [name, { js }])),
  globalOutbound: null,
  limits: { cpuMs: CPU_MS, subRequests: 1_000 },
})).getEntrypoint("Workflows"));

// These workflows mustn't fail because the hub restarted often, or the hub would wait for the job forever.
const inWorker = toService<any>(() => exports.InstanceWorkflows, { concurrency: 20, maxExpiredDeliveries: 1_000 });
const JobBase = DispatcherObject<any>({
  workflows: { ...Object.fromEntries(["main", ...stepIds].map((id) => [id, inWorker])), repo: inSandbox },
}) as unknown as new (ctx: any, env: JobsEnv) => InstanceType<ReturnType<typeof DispatcherObject>> & { ctx: Context };

/**
 * A job's own instance of Durable. Everything in its database can come from the repo's code. The hub deletes it when the
 * job ends, and calls can still arrive after that.
 */
export class JobInstance extends JobBase {
  #installed = () => this.ctx.storage.kv.get("modules") !== undefined;

  /** Saves the program of the repo's workflow. A job keeps the first one. */
  install(modules: Record<string, string>) {
    if (!this.#installed()) this.ctx.storage.kv.put("modules", modules);
  }

  // Durable makes its tables when something reads this, so a late call would bring the database back.
  get durable(): InstanceType<typeof JobBase>["durable"] {
    if (!this.#installed()) throw new Error("The job has ended.");
    return super.durable;
  }

  async alarm() {
    if (this.#installed()) await super.alarm();
  }

  async remove() {
    await this.ctx.storage.deleteAll();
  }

  async start(params: unknown, context: { repo: string; job: string }) {
    await createLocalSdk<any>(this.durable.runtime).trigger({ workflowId: "main", executionId: "main", idempotent: true, params, context });
  }

  async answer(request: string, outcome: Outcome) {
    if (this.#installed()) await saveAnswer(this.durable.runtime.stores, request, outcome);
  }
}
