import { Container } from "@cloudflare/containers";
import { type OutpostConfig, outpostKey } from "@notation/factory/router";
import type { Deployment, JournalOperation, WatchedBuild } from "../lib/deployment/protocol.ts";
import type { Lifecycle } from "../lib/outpost-workers.ts";
import type { BuildWatch } from "./build-watch.ts";
import { filesKey, OutpostIndex } from "./outpost-index.ts";
import type { OutpostSettings } from "./outpost-settings.ts";
import { type OutpostsEnv, settingsOf, sourcesFor } from "./outposts.ts";
import type { DurableObjectNamespace, SecretsStoreSecret } from "./types.ts";

export type DeploymentEnv = OutpostsEnv & {
  BUILDS: DurableObjectNamespace<BuildWatch>;
  DEPLOYMENTS: DurableObjectNamespace<OutpostDeployment>;
  OUTPOST_STATE_TOKEN: SecretsStoreSecret;
  OUTPOST_STATE_URL: string;
  FACTORY_SYNC_KEY: SecretsStoreSecret;
};

type Change = { repo: string } & (
  | { remove: true }
  | { remove: false; outpost: OutpostConfig; files: Record<string, string>; ref: string; executables: string[] }
);

const watch = (env: DeploymentEnv) => env.BUILDS.get(env.BUILDS.idFromName("builds"));
export const deployments = (env: DeploymentEnv) => env.DEPLOYMENTS.get(env.DEPLOYMENTS.idFromName("outposts"));

/** One private Container per hub stage serializes imports, syncs, webhook changes and teardown. */
export class OutpostDeployment extends Container<DeploymentEnv> {
  defaultPort = 8080;
  sleepAfter = "5m";
  #tail: Promise<void> = Promise.resolve();
  #active = false;
  #index = new OutpostIndex(this.ctx.storage, this.env.FACTORY_KV);

  #serialize<T>(operation: (target: OutpostSettings) => Promise<T>) {
    const result = this.#tail.then(async () => {
      this.#active = true;
      try {
        const target = await settingsOf(this.env);
        await this.#index.pin(target, this.env.OUTPOST_STATE_URL);
        return await operation(target);
      } finally {
        this.#active = false;
      }
    });
    this.#tail = result.then(() => {}, () => {});
    return result;
  }

  override async onActivityExpired() {
    if (this.#active) return this.renewActivityTimeout();
    await super.onActivityExpired();
  }

  override async fetch() {
    return new Response("not found", { status: 404 });
  }

  #run = async (job: Deployment) => {
    await this.startAndWaitForPorts({
      startOptions: {
        envVars: {
          FACTORY_OUTPOST_STATE_URL: this.env.OUTPOST_STATE_URL,
          FACTORY_OUTPOST_STATE_TOKEN: await this.env.OUTPOST_STATE_TOKEN.get(),
          CLOUDFLARE_BUILDS_TOKEN: await this.env.CLOUDFLARE_BUILDS_TOKEN.get(),
        },
      },
      cancellationOptions: { instanceGetTimeoutMS: 90_000, portReadyTimeoutMS: 90_000 },
    });
    const response = await this.containerFetch("http://deployer/deployment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(job),
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`Outpost ${job.action} failed for ${job.repo}. ${body.slice(0, 1500)}`);
    return JSON.parse(body) as WatchedBuild[];
  };

  #seed = (worker: string, hash: string) => watch(this.env).adopt(worker, hash);

  repos() {
    return this.#index.repos();
  }

  step({ action, prefix }: Lifecycle) {
    return this.#serialize(async (target) => {
      if (target.prefix !== prefix) throw new Error("The outpost prefix differs from the hub.");
      return this.#index.step(action, target, this.#run, this.#seed);
    });
  }

  apply(change: Change) {
    return this.#serialize(async (target) => {
      if (await this.ctx.storage.get("draining")) throw new Error("The hub is removing its outposts.");
      const { repo } = change;
      await this.#index.adopt(target, repo, this.#run, this.#seed);
      if (change.remove) {
        await this.#index.remove(target, repo, this.#run);
        return [];
      }
      const { outpost, files, ref, executables } = change;
      const sources = await sourcesFor(this.env, target, repo, outpost, files, executables);
      const builds = await this.#index.deploy({ action: "deploy", repo, target, ref, sources }, this.#run);
      await this.env.FACTORY_KV.put(filesKey(repo), JSON.stringify(files));
      await this.env.FACTORY_KV.put(outpostKey(repo), JSON.stringify(outpost));
      for (const { worker, commit } of builds) await watch(this.env).journal({ op: "reported", worker, commit });
      return builds.map((build) => build.container);
    });
  }
}

OutpostDeployment.outboundByHost = {
  "builds.factory": async (request: Request, env: DeploymentEnv) => {
    const operation = await request.json() as JournalOperation;
    return Response.json(await watch(env).journal(operation));
  },
};
