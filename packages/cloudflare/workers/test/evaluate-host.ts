import type { JobAction, JobRequest } from "@notation/factory/router";
import { JobQueue } from "../job-queue.ts";
import { evaluateOutpost, jobSnapshot, replayJob, worktree } from "@notation/factory/deployer";
import { loaderContext } from "../loader.ts";
import type { DurableObjectNamespace, WorkerLoader } from "../types.ts";

// Serves the deployer's evaluate, worktree and replay over fetch, for deployer.test.ts.
export default {
  async fetch(request: Request, env: { LOADER: WorkerLoader; JOBS: DurableObjectNamespace<TestJobs> }) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/jobs/")) {
      const queue = env.JOBS.get(env.JOBS.idFromName(path));
      if (new URL(request.url).searchParams.has("storage")) return Response.json(await queue.keys());
      if (request.method === "GET") return Response.json(await queue.notices());
      return Response.json(await queue.enqueue(await request.json() as JobRequest, { main: "main.js", modules: {} }));
    }
    const { repo, files, trigger, payload, replay } = (await request.json()) as {
      repo: string;
      files: Record<string, string>;
      trigger?: string;
      payload?: unknown;
      replay?: Parameters<typeof replayJob>[1];
    };
    const context = { ...loaderContext(env.LOADER), getFiles: async () => files };
    try {
      if (replay) {
        const { program, outpost } = await jobSnapshot(repo, context);
        return Response.json({ outpost, progress: await replayJob(program, replay, context) });
      }
      if (trigger) return Response.json({ branch: (await worktree(repo, trigger, payload, context)) ?? null });
      return Response.json({ outpost: await evaluateOutpost(repo, files, context) });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) });
    }
  },
};

// The outpost has been removed. The queue should stop each job and report it on its issue.
export class TestJobs extends JobQueue {
  constructor(ctx: ConstructorParameters<typeof JobQueue>[0]) {
    super(ctx, {
      FACTORY_KV: {
        get: async (key: string) => key === "config" ? { connections: { gh: { channel: "CHANNEL" } } } : null,
      },
      CHANNEL: {
        job: async (_repo: string, action: JobAction) => {
          if (action.kind !== "notice") throw new Error("Unexpected job action");
          await ctx.storage.put("notices", [...(await ctx.storage.get("notices") ?? []), action.issue]);
          return { kind: "notified" };
        },
      },
    } as never);
  }

  async keys() {
    return [...(await this.ctx.storage.list()).keys()];
  }

  async notices() {
    return (await this.ctx.storage.get("notices")) ?? [];
  }
}
