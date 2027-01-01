import { JobRecord, RepoQueue } from "@notation/factory/jobs";
import { connectWorld, JobHub as RealHub, JobInstance as RealJob } from "../../packages/cloudflare/workers/durable-jobs.ts";

export * from "../../packages/cloudflare/workers/durable-jobs.ts";

// GitHub and the containers are a fake that answers over a service binding. `GITHUB_KEY` stands for the hub's credentials.
connectWorld((env: { WORLD: { fetch(url: string, init: object): Promise<Response> }; GITHUB_KEY: string }) => {
  const ask = async (what: string, body: unknown) => {
    const response = await env.WORLD.fetch(`http://world/${what}`, {
      method: "POST", headers: { authorization: env.GITHUB_KEY }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(await response.text());
    return await response.json() as any;
  };
  return {
    act: (repo, action, settings) => ask("act", { repo, action, settings }),
    usage: { until: (runtime) => ask("until", { runtime }), limit: (runtime, until) => ask("limit", { runtime, until }) },
    dispatch: (run) => ask("dispatch", run),
    files: { save: (run, files) => ask("save", { run, files }), load: (run) => ask("load", { run }), remove: (job) => ask("remove", { job }) },
    issueRepo: (repo, settings, to) => ask("issueRepo", { repo, settings, to }),
  };
});

/** The calls between the instances after or before which an object restarts, such as "acme/api request after". */
const faults = new Set<string>();

/** Makes the call, and restarts the object before or after it if a test asked for that. The caller gets an error. */
const withFault = async <T>(ctx: any, repo: string, name: string, call: () => Promise<T>): Promise<T> => {
  if (faults.delete(`${repo} ${name} before`)) ctx.abort("The test restarts the object.");
  const result = await call();
  if (faults.delete(`${repo} ${name} after`)) {
    await ctx.storage.sync();
    ctx.abort("The test restarts the object.");
  }
  return result;
};

export class JobHub extends RealHub {
  #ctx = (this as any).ctx;
  request(...args: Parameters<RealHub["request"]>) {
    return withFault(this.#ctx, this.#ctx.id.name, "request", () => super.request(...args));
  }
  finish(...args: Parameters<RealHub["finish"]>) {
    return withFault(this.#ctx, this.#ctx.id.name, "finish", () => super.finish(...args));
  }
  /** Only an agent's or a command's report can have a fault. */
  signal(...args: Parameters<RealHub["signal"]>) {
    const signal = () => super.signal(...args);
    return args[1].kind === "finish" ? withFault(this.#ctx, this.#ctx.id.name, "report", signal) : signal();
  }
  /** What the hub knows about a job, and the locks of the repo. */
  async inspect(job: string) {
    const { stores } = this.durable.runtime;
    const { made } = (await stores.store(JobRecord, job).get()).state;
    return { made, locks: (await stores.store(RepoQueue, this.#ctx.id.name).get()).state.locks };
  }
  addFault(fault: string) {
    faults.add(fault);
  }
  /** The faults that didn't happen yet. */
  openFaults() {
    return [...faults];
  }
}

export class JobInstance extends RealJob {
  #ctx = (this as any).ctx;
  install(modules: Record<string, string>) {
    return withFault(this.#ctx, JSON.parse(this.#ctx.id.name)[0], "install", async () => super.install(modules));
  }
  start(...args: Parameters<RealJob["start"]>) {
    // An object that its alarm started doesn't know its name.
    this.#ctx.storage.kv.put("test-repo", args[1].repo);
    return withFault(this.#ctx, args[1].repo, "start", () => super.start(...args));
  }
  answer(...args: Parameters<RealJob["answer"]>) {
    return withFault(this.#ctx, this.#ctx.storage.kv.get("test-repo"), "answer", () => super.answer(...args));
  }
  remove() {
    return withFault(this.#ctx, this.#ctx.storage.kv.get("test-repo"), "remove", () => super.remove());
  }
  /** What is left in the instance's storage. */
  async left() {
    const tables = this.#ctx.storage.sql.exec("SELECT name FROM sqlite_master WHERE name NOT LIKE '_cf_%'").toArray();
    return { tables: tables.map(({ name }: any) => name), keys: [...this.#ctx.storage.kv.list()].map(([key]) => key), alarm: await this.#ctx.storage.getAlarm() };
  }
  /** Everything that the instance has saved, and the lease of the delivery that runs. */
  async inspect() {
    const { runtime } = this.durable as any;
    const { executions } = await runtime.executions.list();
    const repo = executions.find(({ workflowId }: any) => workflowId === "repo");
    return {
      instance: this.#ctx.id.toString(),
      executions: executions.map(({ executionId, workflowId, status }: any) => ({ executionId, workflowId, status })),
      steps: await runtime.heap.getAllSteps(),
      lease: repo && { executionId: repo.executionId, token: this.#ctx.storage.sql.exec("SELECT lease_token AS token FROM executions WHERE execution_id = ?", repo.executionId).toArray()[0].token },
    };
  }
}

/** Lets the test call the hub's methods. A real hub has its router and the runners' signed tickets here. */
export default {
  async fetch(request: Request, env: { JOB_HUBS: { getByName(name: string): JobHub }; JOB_INSTANCES: { getByName(name: string): JobInstance } }) {
    const { repo, job, method, args } = await request.json() as { repo: string; job?: string; method: string; args: any };
    const target = (job === undefined ? env.JOB_HUBS.getByName(repo) : env.JOB_INSTANCES.getByName(JSON.stringify([repo, job]))) as any;
    return Response.json({ value: await target[method](...args) ?? null });
  },
};
