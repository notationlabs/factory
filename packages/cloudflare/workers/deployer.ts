import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { deploy, evaluateOutpost, worktree } from "@notation/factory/deployer";
import type { ReleaseRequest, ShellRequest } from "@notation/factory";
import { allowsRepo, type OutpostConfig, outpostKey, type Run, type SourceFiles } from "@notation/factory/router";
import { type CredentialRequest, type CredentialResult, updateCredential } from "./credentials.ts";
import { loaderContext } from "./loader.ts";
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

  async credentials(runtimes: string[], repo: string, requested?: string[]) {
    const env: Record<string, string> = {};
    for (const runtime of runtimes) {
      const account = this.env.ACCOUNTS[runtime];
      if (!account) throw new Error(`The hub has no account for the runtime ${runtime}.`);
      for (const name of account.secrets) env[name] = await (this.env[name] as SecretsStoreSecret).get();
    }
    for (const secret of this.env.OUTPOST_SECRETS ?? []) {
      if (requested ? !requested.includes(secret.name) : secret.jobsOnly) continue;
      if (allowsRepo(secret.allowedRepos, repo)) {
        env[secret.name] = await (this.env[secret.binding] as SecretsStoreSecret).get();
      }
    }
    for (const name of requested ?? []) {
      if (!env[name]) throw new Error(`Missing required job secret ${name}`);
    }
    return env;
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
