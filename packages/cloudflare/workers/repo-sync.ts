import { DurableObject } from "cloudflare:workers";
import { redeployRepo, type SourceChange } from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const QUEUE = "queue";

/**
 * Deploys syncs and webhooks one repo per alarm. A cold start or a wait
 * for a previous deployment's lease can outlast a request's waitUntil.
 */
export class RepoSync extends DurableObject<RouterEnv> {
  async start(changes: SourceChange[]) {
    if (!changes.length) return;
    const queued = ((await this.ctx.storage.get(QUEUE)) ?? []) as SourceChange[];
    await this.#save([...queued, ...changes]);
  }

  async alarm() {
    const [change] = ((await this.ctx.storage.get(QUEUE)) ?? []) as SourceChange[];
    if (!change) return;
    await redeployRepo(change, await routerStore(this.env));
    // A webhook can append work while this alarm waits for the deployer.
    const queue = ((await this.ctx.storage.get(QUEUE)) ?? []) as SourceChange[];
    await this.#save(queue.slice(1));
  }

  async #save(changes: SourceChange[]) {
    const storage = this.ctx.storage;
    // The object commits writes made before the next await together.
    await Promise.all([storage.put(QUEUE, changes), changes.length && storage.setAlarm(Date.now())]);
  }
}
