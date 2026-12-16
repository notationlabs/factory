import { WorkerEntrypoint } from "cloudflare:workers";
import { deploy, evaluateOutpost, worktree } from "@notation/factory/deployer";
import type { ReleaseRequest, ShellRequest } from "@notation/factory";
import { allowsRepo, timingSafeEqual, type OutpostConfig, type Run, type SourceFiles } from "@notation/factory/router";
import { deployments, type DeploymentEnv } from "./outpost-deployment.ts";
import { type Claim, outpostWorkerName } from "../lib/deployment/protocol.ts";
import { filesKey } from "./outpost-index.ts";
import { type LifecycleRequest, verifyLifecycle } from "../lib/outpost-workers.ts";
import { loaderContext } from "./loader.ts";
import type { DeployerService } from "./outpost-api.ts";
import runnerModules from "factory:runner-modules";
import { outpostAccess, postRun, publishKey, settingsOf, verifyRun } from "./outposts.ts";
import { listInstances, openShell, releaseShell, verifyOutpostRequest } from "./shell.ts";
import type { R2Bucket, SecretsStoreSecret, WorkerLoader } from "./types.ts";

type Env = DeploymentEnv & {
  LOADER: WorkerLoader;
  FACTORY_BUCKET: R2Bucket;
} & Record<string, unknown>;

/** The bucket key of an object in a container's state store. */
const stateKey = (container: string, key: string) => `outposts/${container}/${key}`;

/** The hub's deployer, which the router calls over its service binding. */
export default class DeployerWorker extends WorkerEntrypoint<Env> implements DeployerService {
  // Cloudflare refuses a Worker whose default export has no event handler,
  // and RPC methods don't count as one.
  fetch() {
    return new Response("not found", { status: 404 });
  }

  #context() {
    const kv = this.env.FACTORY_KV;
    return {
      ...loaderContext(this.env.LOADER),
      putOutpost: async (
        repo: string,
        outpost: OutpostConfig,
        files: Record<string, string>,
        ref: string,
        executables: string[] = [],
      ) => {
        const builds = await deployments(this.env).apply({ remove: false, repo, outpost, files, ref, executables });
        return builds.map(({ container, ref, commit }) => ({ container, ref, commit }));
      },
      getFiles: async (repo: string) =>
        ((await kv.get(filesKey(repo), "json")) ?? undefined) as Record<string, string> | undefined,
      deleteOutpost: async (repo: string) => {
        await deployments(this.env).apply({ remove: true, repo });
      },
    };
  }

  trackedRepos() {
    return deployments(this.env).repos();
  }

  async approveBuild(claim: Claim, authorization: string) {
    const key = await publishKey(await this.env.FACTORY_ROOT_KEY.get(), claim.worker);
    if (!timingSafeEqual(authorization, `Bearer ${key}`)) return;
    return this.env.BUILDS.get(this.env.BUILDS.idFromName("builds")).approve(claim);
  }

  async outpostLifecycle(request: LifecycleRequest) {
    const settings = await settingsOf(this.env);
    if (!(await verifyLifecycle(await this.env.FACTORY_SYNC_KEY.get(), new URL(settings.router).origin, request))) {
      throw new Error("Invalid outpost lifecycle signature.");
    }
    return deployments(this.env).step(request);
  }

  /** Evaluates a repo's `.factory/` files, keyed by their path in `.factory/`, and returns its outpost config. */
  evaluate(repo: string, files: Record<string, string>) {
    return evaluateOutpost(repo, files, this.#context());
  }

  deploy(repo: string, source: SourceFiles) {
    return deploy(repo, source, this.#context());
  }

  async acknowledgeBuild(repo: string, container: string, commit: string) {
    const worker = await outpostWorkerName(await settingsOf(this.env), repo, container);
    await this.env.BUILDS.get(this.env.BUILDS.idFromName("builds")).journal({ op: "reported", worker, commit });
  }

  async currentBuild(repo: string, container: string) {
    const worker = await outpostWorkerName(await settingsOf(this.env), repo, container);
    return (await this.env.BUILDS.get(this.env.BUILDS.idFromName("builds")).journal({ op: "read", worker })).commit;
  }

  remove(repo: string) {
    return this.#context().deleteOutpost(repo);
  }

  worktree(repo: string, trigger: string, payload: unknown) {
    return worktree(repo, trigger, payload, this.#context());
  }

  /** Hands `run` to the outpost Worker of its repo and container id. */
  run(run: Run) {
    return postRun(this.env, run);
  }

  verifyRun(worker: string, timestamp: string, body: string, signature: string) {
    return verifyRun(this.env, worker, timestamp, body, signature);
  }

  async verifyRequest(worker: string, path: string, timestamp: string, body: string, signature: string) {
    return verifyOutpostRequest(await this.env.FACTORY_ROOT_KEY.get(), worker, path, timestamp, body, signature);
  }

  /** The instances of the repo's container that have taken a run. */
  async instances(repo: string, container: string) {
    return listInstances(await outpostAccess(this.env, repo, container), repo, container);
  }

  /** Wakes the instance, restores it, and answers with the SSH command that connects to it. */
  async shell(request: ShellRequest) {
    return openShell(await outpostAccess(this.env, request.repo, request.container), request);
  }

  async release(request: ReleaseRequest) {
    return releaseShell(await outpostAccess(this.env, request.repo, request.container), request);
  }

  async credentials(runtimes: string[], repo: string) {
    const env: Record<string, string> = {};
    for (const runtime of runtimes) {
      const account = this.env.ACCOUNTS[runtime];
      if (!account) throw new Error(`The hub has no account for the runtime ${runtime}.`);
      for (const name of account.secrets) env[name] = await (this.env[name] as SecretsStoreSecret).get();
    }
    for (const secret of this.env.OUTPOST_SECRETS ?? []) {
      if (allowsRepo(secret.allowedRepos, repo)) {
        env[secret.name] = await (this.env[secret.binding] as SecretsStoreSecret).get();
      }
    }
    return env;
  }

  async runnerModule(path: string) {
    return Object.hasOwn(runnerModules, path) ? runnerModules[path]! : null;
  }

  async getState(container: string, key: string) {
    return (await this.env.FACTORY_BUCKET.get(stateKey(container, key)))?.body ?? null;
  }

  // A stream that comes over RPC has no length, and R2 needs one.
  async putState(container: string, key: string, body: ReadableStream | null, length: number) {
    if (!body) {
      await this.env.FACTORY_BUCKET.put(stateKey(container, key), null);
      return;
    }
    const { readable, writable } = new FixedLengthStream(length);
    const piped = body.pipeTo(writable);
    await Promise.all([this.env.FACTORY_BUCKET.put(stateKey(container, key), readable), piped]);
  }
}

export { BuildWatch } from "./build-watch.ts";
export { OutpostDeployment } from "./outpost-deployment.ts";
export { ContainerProxy } from "@cloudflare/containers";
