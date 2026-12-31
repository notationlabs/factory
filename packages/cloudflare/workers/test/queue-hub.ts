import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { createContext, runInContext } from "node:vm";
import { type JobAction, type JobResponse, type JobSignal, type JobState, outpostKey, type PausedJob, type PauseRequest, type Run } from "@notation/factory/router";
import type { Workflow } from "../../../factory/contracts/job.ts";
import type { replay as Replay } from "../../../factory/deployer/replay.ts";
import { JobHub, type Work } from "../../../factory/router/test/job-hub.ts";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }
    : next(specifier, context),
});
const { JobQueue } = await import("../job-queue.ts");

// A replay replaces the global `Date`. The deployer runs each one in an isolate, so replays at the same time need their own globals here.
const source = stripTypeScriptTypes(readFileSync(new URL("../../../factory/deployer/replay.ts", import.meta.url), "utf8")).replace(/^export /gm, "");
const isolatedReplay: typeof Replay = (...args) => runInContext(`${source}\nreplay`, createContext({ setTimeout }))(...args);

export class Crash extends Error {}

/**
 * The real `JobQueue` on storage in memory, with the fake code host of `JobHub`. The test moves the clock and runs the
 * alarms. Each call gets a new object, so a job can't depend on what an earlier call left in memory.
 */
export class QueueHub {
  readonly accounts: Map<string, number>;
  readonly storage = new Map<string, unknown>();
  /** When the alarm is set for. */
  alarm: number | null = null;
  readonly hub: JobHub;
  /** Called at the start of each remote call that has an effect. */
  onEffect: (effect: JobAction | Run) => void | Promise<void> = () => {};
  onToken: () => void | Promise<void> = () => {};
  /** Called when the alarm reads the outpost, just before the steps of a job. */
  onOutpost: () => void | Promise<void> = () => {};
  snapshot?: () => Promise<unknown>;
  /** The JobQueue class to use, such as that of an older version. */
  Queue: new (...args: any[]) => any = JobQueue;
  #serial: Promise<unknown> = Promise.resolve();
  readonly #workflow: Workflow;

  constructor(workflow: Workflow, accounts = new Map<string, number>()) {
    this.accounts = accounts;
    this.#workflow = workflow;
    this.hub = new JobHub(workflow);
  }

  /** The object. It throws from the storage operation number `crashAt`, as if it had stopped there. */
  queue(crashAt = Infinity) {
    let operations = 0;
    const check = () => {
      if (++operations >= crashAt) throw new Crash("The object stopped.");
    };
    const storage = {
      get: async (key: string) => (check(), structuredClone(this.storage.get(key))),
      put: async (key: string, value: unknown) => (check(), void this.storage.set(key, structuredClone(value))),
      delete: async (key: string) => (check(), this.storage.delete(key)),
      list: async ({ prefix, limit }: { prefix: string; limit?: number }) => (check(), structuredClone(new Map(
        [...this.storage].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => a < b ? -1 : 1).slice(0, limit)))),
      getAlarm: async () => (check(), this.alarm),
      setAlarm: async (at: number) => (check(), void (this.alarm = at)),
      deleteAlarm: async () => (check(), void (this.alarm = null)),
      transaction: <T>(fn: (tx: unknown) => Promise<T>) => {
        const result = this.#serial.then(async () => {
          check();
          const before = new Map(this.storage);
          const { alarm } = this;
          try {
            return await fn(storage);
          } catch (error) {
            this.storage.clear();
            for (const [key, value] of before) this.storage.set(key, value);
            this.alarm = alarm;
            throw error;
          }
        });
        this.#serial = result.catch(() => {});
        return result;
      },
    };
    const { store } = this.hub;
    const channel = store.channel("gh")!;
    const { onEffect, onToken, snapshot } = this;
    return new this.Queue({ storage }, {
      JOBS: {
        idFromName: (name: string) => name,
        get: (name: string) => {
          if (name !== "usage") throw new Error(name);
          return new JobQueue({ storage: {
            get: async (key: string) => this.accounts.get(key),
            put: async (key: string, value: number) => this.accounts.set(key, value),
          } }, {} as never);
        },
      },
      FACTORY_KV: { get: async (key: string) => {
        if (key === "config") return store.config;
        await this.onOutpost();
        return key === outpostKey("acme/api") ? this.hub.outpost : null;
      } },
      FACTORY_ROOT_KEY: { get: async () => "root" },
      FACTORY_DEPLOYER: {
        ...store.deployer,
        replay: (_program: unknown, input: Parameters<typeof Replay>[1]) => isolatedReplay(async () => this.#workflow, structuredClone(input)),
        ...(snapshot && { jobSnapshot: snapshot }),
        run: async (run: Run) => {
          await onEffect(run);
          return store.deployer!.run(run);
        },
      },
      gh: {
        token: async (repo: string, permissions: Record<string, "read">) => {
          await onToken();
          return channel.token(repo, permissions);
        },
        job: async (repo: string, action: JobAction): Promise<JobResponse> => {
          await onEffect(action);
          return channel.job!(repo, action);
        },
      },
    });
  }

  enqueue(issue: number): Promise<boolean> {
    const { agents, containers, jobs } = this.hub.outpost;
    return this.queue().enqueue({
      repo: "acme/api", connection: "github/gh", origin: "https://router", name: "change", action: "labeled", delivery: crypto.randomUUID(),
      issue: { number: issue, title: "Test", body: "" }, agents, secrets: jobs!.change!.secrets, container: { id: "dev", files: containers.dev!.files },
      program: { main: "", modules: {} },
    });
  }

  pause(request: Omit<PauseRequest, "paused"> = {}): Promise<PausedJob[] | undefined> {
    return this.queue().pause({ paused: true, ...request });
  }

  resume(request: Omit<PauseRequest, "paused"> = {}): Promise<PausedJob[] | undefined> {
    return this.queue().pause({ paused: false, ...request });
  }

  signal(run: Run, event: JobSignal): Promise<boolean> {
    return this.queue().signal(run.id, event);
  }

  /** Runs the alarm if it's due. Resolves to whether it was. */
  async tick(crashAt?: number) {
    if (this.alarm === null || this.alarm > Date.now()) return false;
    this.alarm = null;
    try {
      await this.queue(crashAt).alarm();
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
      // The platform tries a failed alarm again.
      const retry = Date.now() + 2000;
      this.alarm = this.alarm === null ? retry : Math.min(this.alarm, retry);
    }
    return true;
  }

  /** Runs alarms until none is due. */
  async settle() {
    for (let i = 0; await this.tick(); i++) if (i > 200) throw new Error("The alarm never rests.");
  }

  /** Has the run's agent claim it and report. */
  async finish(run: Run, report: ReturnType<Work> = this.hub.work(run)) {
    if (!await this.signal(run, { kind: "claim" })) return false;
    return this.report(run, report);
  }

  report(run: Run, report: ReturnType<Work> = this.hub.work(run)) {
    const { verdict, summary = "ok", ...rest } = report!;
    const { base, candidate } = run.job!;
    return this.signal(run, {
      kind: "finish", text: "", report: { commit: candidate?.head ?? base.sha, ...(verdict && { job: { verdict, summary } }), ...rest },
    });
  }

  /** The issue's job as it's saved. Its record has parts if it's large, which these tests never make it. */
  job(issue: number) {
    return [...this.storage].find(([key, job]) => key.startsWith("pending/") && (job as JobState).issue.number === issue)?.[1] as JobState | undefined;
  }

  /** The text that the issue's job ended with. */
  outcome(issue: number) {
    return [...this.hub.comments.values()].filter((comment) => comment.issue === issue).at(-1)?.text;
  }
}
