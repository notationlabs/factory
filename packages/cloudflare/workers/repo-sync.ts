import { DurableObject } from "cloudflare:workers";
import { type ContainerBuild, recordBuild, redeployRepo, type SourceChange } from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const QUEUE = "queue";
type Pending = SourceChange & { retries?: number; due?: number };
const MAX_RETRIES = 12;

/**
 * Deploys syncs and webhooks one repo per alarm. A cold start or a wait
 * for a previous deployment's lease can outlast a request's waitUntil.
 */
export class RepoSync extends DurableObject<RouterEnv> {
  #tail = Promise.resolve();

  // Each container has its own object. KV can still return queued after a successful write of the final state.
  recordBuild(repo: string, container: string, build: ContainerBuild) {
    const result = this.#tail.then(async () => {
      const store = await routerStore(this.env);
      const log = store.deploys!;
      store.deploys = {
        ...log,
        build: async () => (await this.ctx.storage.get("latest")) ?? log.build(repo, container),
        putBuild: async (repo, container, next) => {
          await log.putBuild(repo, container, next);
          await this.ctx.storage.put("latest", next);
        },
      };
      await recordBuild(store, repo, container, build);
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  async #queue(): Promise<Pending[]> {
    return (await this.ctx.storage.get(QUEUE)) ?? [];
  }

  async start(changes: SourceChange[]) {
    if (!changes.length) return;
    await this.#save([...await this.#queue(), ...changes]);
  }

  async alarm() {
    const pending = await this.#queue();
    const index = pending.findIndex(({ due }) => !due || due <= Date.now());
    const change = pending[index];
    if (!change) return this.#save(pending);
    let retry = true;
    try {
      retry = await redeployRepo(change, await routerStore(this.env)) === "retry";
    } catch (error) {
      console.error(JSON.stringify({ repo: change.repo, error: String(error) }));
    }
    // A webhook can append work while this alarm waits for the deployer.
    const queue = await this.#queue();
    queue.splice(index, 1);
    const retries = change.retries ?? 0;
    if (retry && retries >= MAX_RETRIES) {
      console.error(JSON.stringify({ repo: change.repo, retries, error: "Sync retries exhausted. Check the deploy log." }));
    } else if (retry) {
      const delay = Math.min(30_000 * 2 ** retries, 15 * 60_000);
      // A retry must read the current branch, not roll back a newer push.
      queue.push({ repo: change.repo, removed: change.removed, retries: retries + 1, due: Date.now() + delay });
    }
    await this.#save(queue);
  }

  async #save(changes: Pending[]) {
    const storage = this.ctx.storage;
    const due = Math.min(...changes.map((change) => change.due ?? Date.now()));
    // The object commits writes made before the next await together.
    await Promise.all([storage.put(QUEUE, changes), changes.length && storage.setAlarm(due)]);
  }
}
