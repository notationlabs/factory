import { resolve } from "node:path";
import { convertV4MiniflareOptions, Miniflare, Response } from "miniflare";
import { rolldown } from "rolldown";
import { World } from "./world.ts";
import { REPO } from "./memory-hub.ts";

const root = import.meta.dirname;

/** Bundles a module for a Worker. `workflow` is the file that `factory:workflow` stands for. */
export const bundle = async (entry: string, workflow?: string) => {
  const build = await rolldown({
    input: resolve(root, entry), platform: "node", external: [/^cloudflare:/, /^node:/], logLevel: "silent",
    plugins: [{ name: "workflow", resolveId: (id) => id === "factory:workflow" ? resolve(root, workflow!) : undefined }],
  });
  const { output } = await build.generate({ format: "esm", codeSplitting: false });
  await build.close();
  return output[0].code;
};

/** Where the runners of a world send their signals. A restarted hub takes the place of the one before. */
const hubs = new WeakMap<World, World["signal"]>();

export const CREDENTIAL = "the-hubs-github-key";

/**
 * A hub in workerd, the runtime of Cloudflare Workers. Each repo and each job have their own Durable Object, and a
 * repo's workflow runs in isolates of the Worker Loader. GitHub and the containers are the fake world in this process.
 */
export const workerHub = async (persist?: string, world = new World(), repos = new Map<string, string>()) => {
  let calls = 0;
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    name: "hub",
    modules: [{ type: "ESModule", path: "hub.js", contents: await bundle("door.ts") }],
    compatibilityDate: "2026-10-12",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { JOB_HUBS: { className: "JobHub", useSQLite: true }, JOB_INSTANCES: { className: "JobInstance", useSQLite: true } },
    workerLoaders: { LOADER: {} },
    bindings: { GITHUB_KEY: CREDENTIAL },
    serviceBindings: {
      WORLD: async (request: any) => {
        calls++;
        if (request.headers.get("authorization") !== CREDENTIAL) return new Response("No credential", { status: 401 });
        const body = await request.json() as any;
        const { ports } = world;
        const value = await {
          act: () => ports.act(body.repo, body.action, body.settings),
          until: () => ports.usage.until(body.runtime),
          limit: () => ports.usage.limit(body.runtime, body.until),
          dispatch: () => {
            repos.set(body.id, body.repo);
            return ports.dispatch(body);
          },
          save: () => ports.files.save(body.run, body.files),
          load: () => ports.files.load(body.run),
          remove: () => ports.files.remove(body.job),
          issueRepo: () => ports.issueRepo(body.repo, body.settings, body.to),
        }[new URL(request.url).pathname.slice(1) as "act"]();
        return Response.json(value ?? null);
      },
    },
  } as any), ...(persist && { resourcePersistencePath: persist }) });
  const send = async (body: { repo: string; job?: string; method: string; args: unknown[] }) => {
    const response = await mf.dispatchFetch("http://hub/", { method: "POST", body: JSON.stringify(body) });
    if (!response.ok) throw new Error(await response.text());
    return (await response.json() as any).value;
  };
  // The router uses the lower case of a repo's name too.
  const call = (repo: string, method: string, ...args: unknown[]) => send({ repo: repo.toLowerCase(), method, args });
  hubs.set(world, (run, signal) => call(repos.get(run)!, "signal", run, signal));
  world.signal = async (run, signal) => {
    // A runner sends its report again while the hub restarts.
    for (let tries = 0; ; tries++) {
      try {
        return await hubs.get(world)!(run, signal);
      } catch (error) {
        if (tries === 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  };
  const programs = new Map<string, Promise<string>>();
  return {
    world, call, repos,
    calls: () => calls,
    /** Reads what the instance of a job has saved. */
    inspect: (issue: number, repo = REPO) => send({ repo, job: `job-${issue}`, method: "inspect", args: [] }),
    /** Waits until the instance of a job has nothing in its storage. */
    async removed(issue: number, repo = REPO) {
      let left: any;
      for (const end = Date.now() + 40_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
        left = await send({ repo, job: `job-${issue}`, method: "left", args: [] });
        if (!left.tables.length && !left.keys.length && left.alarm === null) return;
      }
      throw new Error(`job-${issue} still has ${JSON.stringify(left)}.`);
    },
    async start(issue: number, workflow = "workflow.ts", repo = REPO, body: string | null = null, limitMs?: number) {
      if (!programs.has(workflow)) programs.set(workflow, bundle(workflow.startsWith("repos/") ? "sandbox.ts" : "service.ts", workflow));
      const params = {
        name: "feature", repo, issue: { number: issue, title: `Issue ${issue}`, body },
        agents: { builder: { runtime: "claude" }, reviewer: { runtime: "claude" } }, secrets: ["TOKEN"], ...(limitMs && { limitMs }),
      };
      await call(repo, "enqueue", `job-${issue}`, params, { "sandbox.js": await programs.get(workflow) });
    },
    async outcome(issue: number, seconds = 60) {
      for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
        const comment = world.comments.get(`job-${issue}`);
        if (comment) return comment.text;
      }
      throw new Error(`job-${issue} has no outcome after ${seconds} seconds.`);
    },
    stop: () => mf.dispose(),
  };
};
