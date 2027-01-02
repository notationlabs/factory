import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { deploy, evaluateOutpost, jobSnapshot, type Program, replayJob, savedJobProgram, worktree } from "@notation/factory/deployer";
import type { ReleaseRequest, ShellRequest } from "@notation/factory";
import { type OutpostConfig, outpostKey, type Run, type SourceFiles } from "@notation/factory/router";
import { type CredentialRequest, type CredentialResult, containerCredentials, updateCredential } from "./credentials.ts";
import { loaderContext } from "./loader.ts";
import { pullImage } from "../lib/images.ts";
import { settingsOf } from "./outpost-settings.ts";
import type { DeployerService } from "./outpost-api.ts";
import runnerModules from "factory:runner-modules";
import type { OutpostDeployment } from "./outpost-deployment.ts";
import { outpostAccess, outpostSources, type OutpostsEnv, postRun, verifyRun } from "./outposts.ts";
import { listInstances, openShell, releaseShell, verifyOutpostRequest } from "./shell.ts";
import type { DurableObjectNamespace, R2Bucket, SecretsStoreSecret, WorkerLoader } from "./types.ts";

type Env = OutpostsEnv & {
  LOADER: WorkerLoader;
  FACTORY_BUCKET: R2Bucket;
  OUTPOSTS: DurableObjectNamespace<OutpostDeployment>;
  CREDENTIALS: DurableObjectNamespace<AccountCredential>;
  /** The Fly.io token, if the hub runs containers as Sprites. */
  SPRITES_TOKEN?: SecretsStoreSecret;
  /** The names of the hub's services. */
  SERVICE_NAMES: string[];
} & Record<string, unknown>;

/** The KV key of the `.factory/` files that a repo's outpost was deployed from. */
const filesKey = (repo: string) => `outpost-files/${repo.toLowerCase()}`;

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
    const deployment = (repo: string) => this.env.OUTPOSTS.get(this.env.OUTPOSTS.idFromName(repo.toLowerCase()));
    return {
      ...loaderContext(this.env.LOADER),
      putOutpost: async (
        repo: string,
        outpost: OutpostConfig,
        files: Record<string, string>,
        ref: string,
        executables: string[] = [],
      ) => {
        const started = await deployment(repo).deploy(repo, ref, await outpostSources(this.env, repo, outpost, files, executables));
        await kv.put(filesKey(repo), JSON.stringify(files));
        await kv.put(outpostKey(repo), JSON.stringify(outpost));
        return started;
      },
      getFiles: async (repo: string) =>
        ((await kv.get(filesKey(repo), "json")) ?? undefined) as Record<string, string> | undefined,
      deleteOutpost: async (repo: string) => {
        await deployment(repo).destroy(repo);
        await kv.delete(outpostKey(repo));
        await kv.delete(filesKey(repo));
      },
    };
  }

  /** Evaluates a repo's `.factory/` files, keyed by their path in `.factory/`, and returns its outpost config. */
  evaluate(repo: string, files: Record<string, string>) {
    return evaluateOutpost(repo, files, this.#context());
  }

  deploy(repo: string, source: SourceFiles) {
    return deploy(repo, source, this.#context());
  }

  remove(repo: string) {
    return this.#context().deleteOutpost(repo);
  }

  worktree(repo: string, trigger: string, payload: unknown) {
    return worktree(repo, trigger, payload, this.#context());
  }

  jobSnapshot(repo: string, job?: string) {
    return jobSnapshot(repo, this.#context(), job);
  }

  async savedJobProgram(...workflow: Parameters<typeof savedJobProgram>) {
    return savedJobProgram(...workflow);
  }

  replay(program: Program, input: Parameters<typeof replayJob>[1]) {
    return replayJob(program, input, this.#context());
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

  credentials(runtimes: string[], repo: string, requested?: string[]) {
    return containerCredentials(this.env, runtimes, repo, requested);
  }

  async sprites(worker: string) {
    if (!this.env.SPRITES_TOKEN) throw new Error("The hub has no Fly.io token for Sprites. Deploy the hub, and then this repo again.");
    const [token, { accountId }, builds] = await Promise.all([
      this.env.SPRITES_TOKEN.get(),
      settingsOf(this.env),
      this.env.CLOUDFLARE_BUILDS_TOKEN.get(),
    ]);
    return { token, services: this.env.SERVICE_NAMES, ...(await pullImage(builds, accountId, worker)) };
  }

  async credential(request: CredentialRequest): Promise<CredentialResult> {
    if (!Object.values(this.env.ACCOUNTS).some((account) => account.secrets.includes(request.name))) return { status: 403 };
    const store = this.env.CREDENTIALS;
    return store.get(store.idFromName(request.name)).update(request);
  }

  failedBuild(repo: string, container: string) {
    return this.env.OUTPOSTS.get(this.env.OUTPOSTS.idFromName(repo.toLowerCase())).failedBuild(container);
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

export { OutpostDeployment } from "./outpost-deployment.ts";

/** All containers using the same vault binding must take turns refreshing it. */
export class AccountCredential extends DurableObject<Env> {
  update(request: CredentialRequest): Promise<CredentialResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const seed = await (this.env[request.name] as SecretsStoreSecret).get();
      return updateCredential(this.ctx.storage, seed, request);
    });
  }
}
