import type { JobAction, JobRequest, JobWatch, OldJob, Run } from "@notation/factory/router";
import { JobQueue } from "../job-queue.ts";
import { evaluateOutpost, jobSnapshot, type Program, replayJob, savedJobProgram, worktree } from "@notation/factory/deployer";
import { loaderContext } from "../loader.ts";
import type { DurableObjectNamespace, WorkerLoader } from "../types.ts";

// Serves the deployer's evaluate, worktree and replay over fetch, for deployer.test.ts.
export default {
  async fetch(request: Request, env: { LOADER: WorkerLoader; JOBS: DurableObjectNamespace<TestJobs>; UPGRADED: DurableObjectNamespace<UpgradedJobs> }) {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/jobs/")) {
      const queue = env.JOBS.get(env.JOBS.idFromName(path));
      if (new URL(request.url).searchParams.has("storage")) return Response.json(await queue.keys());
      if (request.method === "GET") return Response.json(await queue.notices());
      return Response.json(await queue.enqueue({ ...await request.json() as JobRequest, program: { main: "main.js", modules: {} } }));
    }
    if (path.startsWith("/upgraded/")) {
      const queue = env.UPGRADED.get(env.UPGRADED.idFromName(path));
      if (request.method === "GET") return Response.json(await queue.state());
      return Response.json(await queue.restore(await request.json() as Parameters<UpgradedJobs["restore"]>[0]));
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

// A queue that starts with the storage of version 0.14.1. Its runners approve everything.
export class UpgradedJobs extends JobQueue {
  constructor(ctx: ConstructorParameters<typeof JobQueue>[0], env: { LOADER: WorkerLoader }) {
    const act = async (action: JobAction) => {
      const log = (await ctx.storage.get("log") ?? []) as unknown[];
      if (action.kind !== "base" && action.kind !== "checks") await ctx.storage.put("log", [...log, { ...action, files: undefined }]);
      const main = (await ctx.storage.get("main") ?? "base-0") as string;
      switch (action.kind) {
        case "base": return { kind: "base", base: { branch: "main", sha: main } };
        case "checks": return { kind: "checks", pending: [], failed: [] };
        case "publish": return { kind: "published", candidate: { head: `head-${action.issue.number}`, pull: 100 + action.issue.number, base: action.base.sha } };
        case "merge":
          await ctx.storage.put("main", action.candidate.head);
          return { kind: "merged" };
        case "notice": return { kind: "notified" };
      }
    };
    super(ctx, {
      JOBS: { idFromName: () => "usage", get: () => ({ usage: async () => 0 }) },
      FACTORY_ROOT_KEY: { get: async () => "root" },
      FACTORY_KV: {
        get: async (key: string) => key === "config"
          ? { connections: { "github/gh": { channel: "CHANNEL" } }, codeHost: { provider: "github", connection: "gh", allow: [{ owner: "acme" }] } }
          : ctx.storage.get("outpost"),
      },
      CHANNEL: { token: async () => "clone", job: (_repo: string, action: JobAction) => act(action) },
      FACTORY_DEPLOYER: {
        savedJobProgram: async (...workflow: Parameters<typeof savedJobProgram>) => savedJobProgram(...workflow),
        replay: (program: Program, input: Parameters<typeof replayJob>[1]) => replayJob(program, input, loaderContext(env.LOADER)),
        run: async (run: Run) => {
          ctx.waitUntil(this.report(run));
          return "queued";
        },
      },
    } as never);
  }

  async restore({ jobs, watches, outpost }: { jobs: OldJob[]; watches: [string, JobWatch][]; outpost: unknown }) {
    const { storage } = this.ctx;
    await storage.put("outpost", outpost);
    for (const [index, job] of jobs.entries()) await storage.put(`pending/${String(index + 1).padStart(16, "0")}`, job);
    for (const [id, watch] of watches) await storage.put(`watch/${id}`, watch);
    await storage.setAlarm(Date.now());
    return true;
  }

  async report({ id, job }: Run) {
    const { command, edit, base, candidate, name } = job!;
    await this.ctx.storage.put("runs", [...((await this.ctx.storage.get("runs") ?? []) as string[]), name]);
    // The queue saves the watch before it dispatches the run.
    await this.signal(id, { kind: "claim" });
    await this.signal(id, { kind: "finish", text: "", report: {
      commit: candidate?.head ?? base.sha,
      ...(command ? { command: { code: 0, stdout: '[{"name":"live","status":"passed"}]', stderr: "" } } : { job: { verdict: "approved", summary: "ok" } }),
      ...(edit && { files: [{ path: "README.md", mode: "100644", content: "new" }] }),
    } });
  }

  async state() {
    const all = await this.ctx.storage.list();
    return { keys: [...all.keys()], log: all.get("log") ?? [], runs: all.get("runs") ?? [] };
  }
}
