import { DurableObject } from "cloudflare:workers";
import { redeployRepo, type SourceChange } from "@notation/factory/router";
import { retryAt } from "./backoff.ts";
import { routerStore, type RouterEnv } from "./router-store.ts";

const QUEUE = "queue";
const MAX_RETRIES = 12;
type Pending = { repo: string; removed?: boolean; revision?: number; retries?: number; due?: number };

/** Each alarm handles one repo. A cold Container can outlast the webhook's waitUntil. */
export class RepoSync extends DurableObject<RouterEnv> {
  async #queue() {
    const changes: Pending[] = await this.ctx.storage.get(QUEUE) ?? [];
    return new Map(changes.map((change) => [change.repo.toLowerCase(), change]));
  }

  async start(changes: SourceChange[]) {
    if (!changes.length) return;
    const queue = await this.#queue();
    for (const { repo, removed } of changes) {
      const key = repo.toLowerCase();
      const pending = queue.get(key);
      if (removed && pending?.removed) continue;
      queue.delete(key);
      queue.set(key, { repo, removed, revision: (pending?.revision ?? 0) + 1 });
    }
    await this.#save(queue);
  }

  async alarm() {
    const pending = await this.#queue();
    const change = [...pending.values()].find(({ due }) => !due || due <= Date.now());
    if (!change) return this.#save(pending);
    const { repo, removed, retries = 0 } = change;
    let retry = true;
    try {
      // Webhooks can arrive out of order. Read the default branch when the job actually runs.
      retry = await redeployRepo({ repo, removed }, await routerStore(this.env), retries >= MAX_RETRIES) === "retry";
    } catch (error) {
      console.error(JSON.stringify({ repo, error: String(error) }));
    }
    const queue = await this.#queue();
    const key = repo.toLowerCase();
    if (queue.get(key)?.revision !== change.revision) return;
    queue.delete(key);
    if (retry && retries >= MAX_RETRIES) {
      console.error(JSON.stringify({ repo, retries, error: "Sync retries exhausted. Check the deploy log." }));
    } else if (retry) {
      queue.set(key, { ...change, retries: retries + 1, due: retryAt(retries) });
    }
    await this.#save(queue);
  }

  async #save(queue: Map<string, Pending>) {
    const { storage } = this.ctx;
    const changes = [...queue.values()];
    const due = Math.min(...changes.map((change) => change.due ?? Date.now()));
    await Promise.all([storage.put(QUEUE, changes), changes.length && storage.setAlarm(due)]);
  }
}
