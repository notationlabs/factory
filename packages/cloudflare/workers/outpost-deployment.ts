import { Container } from "@cloudflare/containers";
import { type OutpostConfig, outpostKey } from "@notation/factory/router";
import { checkEmptyNamespace } from "../lib/deployment/artifacts.ts";
import { sendDeployment } from "../lib/deployment/client.ts";
import { type Deployment, DeploymentRejected, type JournalOperation, type WatchedBuild } from "../lib/deployment/protocol.ts";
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
      cancellationOptions: { instanceGetTimeoutMS: 90_000, portReadyTimeoutMS: 90_000 },
    });
    return sendDeployment(job, async () => ({
      url: this.env.OUTPOST_STATE_URL,
      stateToken: await this.env.OUTPOST_STATE_TOKEN.get(),
      buildsToken: await this.env.CLOUDFLARE_BUILDS_TOKEN.get(),
    }), (request) => this.containerFetch(request));
  };

  repos() {
    return this.#index.repos();
  }

  step(command: Lifecycle) {
    return this.#serialize(async (target) => {
      const { action, prefix } = command;
      if (target.prefix !== prefix) throw new Error("The outpost prefix differs from the hub.");
      const result = await this.#index.step(action, target, this.#run);
      if (action === "destroy" && result.done) {
        // The hub can remove the state store and deployer as soon as this step succeeds.
        await checkEmptyNamespace(await this.env.CLOUDFLARE_BUILDS_TOKEN.get(), target.accountId, target.namespace);
      }
      return result;
    });
  }

  retry(build: WatchedBuild) {
    return this.#serialize(async (target) => {
      if (await this.ctx.storage.get("draining")) return false;
      const started = await this.#run({ action: "retry", target, repo: build.repo, build });
      return started.length > 0;
    });
  }

  apply(change: Change) {
    return this.#serialize(async (target) => {
      if (await this.ctx.storage.get("draining")) throw new Error("The hub is removing its outposts.");
      const { repo } = change;
      const sources = change.remove ? [] : await sourcesFor(this.env, target, repo, change.outpost, change.files, change.executables);
      await this.#index.adopt(target, repo, this.#run);
      if (change.remove) {
        await this.#index.remove(target, repo, this.#run);
        return [];
      }
      const { outpost, files, ref } = change;
      const builds = await this.#index.deploy({ action: "deploy", repo, target, ref, sources }, this.#run);
      await this.env.FACTORY_KV.put(filesKey(repo), JSON.stringify(files));
      await this.env.FACTORY_KV.put(outpostKey(repo), JSON.stringify(outpost));
      return builds;
    }).catch((error) => {
      // RPC does not preserve custom Error classes. Only deploy can return a failed status.
      if (!change.remove && error instanceof DeploymentRejected) return { error: error.message };
      throw error;
    });
  }
}

OutpostDeployment.outboundByHost = {
  "builds.factory": async (request: Request, env: DeploymentEnv) => {
    const operation = await request.json() as JournalOperation;
    return Response.json(await watch(env).journal(operation));
  },
};
