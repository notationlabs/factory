import { registerHooks } from "node:module";
import type { RouterStore } from "@notation/factory/router";

registerHooks({
  resolve: (specifier, context, next) => specifier === "cloudflare:workers"
    ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }
    : next(specifier, context),
});
const { JobQueue } = await import("../../packages/cloudflare/workers/job-queue.ts");

/** Starts a fresh Durable Object on every alarm so the test also exercises recovery. */
export const jobQueue = (store: () => RouterStore, errors: unknown[]) => {
  const saved = new Map<string, unknown>();
  let next: number | null = null;
  let working = false;
  let timer: NodeJS.Timeout;
  let serial = Promise.resolve();
  const schedule = () => {
    if (working || next === null) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      next = null;
      working = true;
      try {
        await queue().alarm();
      } catch (error) {
        errors.push(error);
      } finally {
        working = false;
        schedule();
      }
    }, Math.max(0, next - Date.now())).unref();
  };
  const storage = {
    get: async (key: string) => structuredClone(saved.get(key)),
    put: async (key: string, value: unknown) => saved.set(key, structuredClone(value)),
    delete: async (key: string) => saved.delete(key),
    list: async ({ prefix, limit }: { prefix: string; limit?: number }) =>
      structuredClone(new Map([...saved].filter(([key]) => key.startsWith(prefix)).slice(0, limit))),
    getAlarm: async () => next,
    setAlarm: async (at: number) => {
      next = at;
      schedule();
    },
    deleteAlarm: async () => {
      next = null;
      clearTimeout(timer);
    },
    transaction: <T>(fn: (tx: unknown) => Promise<T>) => {
      const result = serial.then(() => fn(storage));
      serial = result.then(() => {}, () => {});
      return result;
    },
  };
  const queue = () => {
    const hub = store();
    return new JobQueue({ storage } as never, {
      JOBS: { idFromName: () => "usage", get: queue },
      FACTORY_KV: { get: (key: string) => key === "config" ? hub.config : hub.outpost(key.slice("outposts/".length)) },
      FACTORY_ROOT_KEY: { get: hub.rootKey },
      FACTORY_DEPLOYER: hub.deployer,
      CHANNEL_GH: hub.channel("CHANNEL_GH"),
    } as never);
  };
  return queue;
};
