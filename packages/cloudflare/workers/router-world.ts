import { currentJob, issueTarget, type JobSettings, type RouterStore, startRun } from "@notation/factory/router";
import type { JobFile, RunRequest } from "@notation/factory/jobs";
import type { World } from "./durable-jobs.ts";
import { type RouterEnv, routerStore } from "./router-store.ts";

const filesKey = (run: string) => `job-files/${run}.json`;

const codeHost = ({ config, channel }: RouterStore) => {
  const key = `${config.codeHost?.provider}/${config.codeHost?.connection}`;
  const found = channel(config.connections?.[key]?.channel ?? "");
  if (!found?.job) throw new Error("The hub has no code host that can run jobs.");
  return found;
};

/** The object that knows until when each runtime's account is out of usage. */
export const accounts = (env: RouterEnv) => env.JOBS.get(env.JOBS.idFromName("usage"));

/** A value from another Worker can be disposed, and Durable only saves plain ones. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Connects the jobs to the hub's code host and to the containers of the repo's outpost. */
export const routerWorld = (env: RouterEnv): World => ({
  act: async (repo, action, settings) => {
    const store = await routerStore(env);
    if (settings) await currentJob(repo, settings as JobSettings, store);
    return plain(await codeHost(store).job!(repo, action));
  },
  issueRepo: async (repo, settings, to) => issueTarget(repo, settings as JobSettings, to, await routerStore(env)),
  dispatch: async (run: RunRequest) => startRun(run, await routerStore(env)),
  // The jobs with `run` use the same accounts.
  usage: {
    until: async (runtime) => accounts(env).usage(runtime),
    limit: async (runtime, until) => { await accounts(env).usage(runtime, until); },
  },
  files: {
    save: async (run, files) => { await env.FACTORY_BUCKET.put(filesKey(run), JSON.stringify(files)); },
    load: async (run) => {
      const saved = await env.FACTORY_BUCKET.get(filesKey(run));
      if (!saved) throw new Error(`The hub has no files of run ${run}.`);
      return await new Response(saved.body).json() as JobFile[];
    },
    remove: async (job) => {
      for (;;) {
        const { objects } = await env.FACTORY_BUCKET.list({ prefix: `job-files/${job}_` });
        if (!objects.length) return;
        await env.FACTORY_BUCKET.delete(objects.map(({ key }) => key));
      }
    },
  },
});
