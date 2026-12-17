import { DurableObject } from "cloudflare:workers";
import { redeployRepo, type SourceChange } from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const PREFIX = "change/";

/** How often a change is tried. With the delays below, that takes about an hour. */
const MAX_ATTEMPTS = 8;

const retryDelay = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000);

type Pending = { id: string; change: SourceChange; attempts: number; due: number };

/**
 * Deploys repos one at a time, one repo for each alarm, so no request's
 * time limit cuts the deploys off. Retries a deploy that fails. The router
 * hosts one object.
 */
export class RepoSync extends DurableObject<RouterEnv> {
  /** Queues `changes`. Each one replaces an earlier change of its repo. */
  async start(changes: SourceChange[]) {
    for (const change of changes) {
      const pending: Pending = { id: crypto.randomUUID(), change, attempts: 0, due: Date.now() };
      await this.ctx.storage.put(PREFIX + change.repo.toLowerCase(), pending);
    }
    if (changes.length) await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const next = await this.#next();
    if (next && next.due <= Date.now()) await this.#deploy(next);
    const left = await this.#next();
    if (left) await this.ctx.storage.setAlarm(Math.max(left.due, Date.now()));
  }

  async #next(): Promise<Pending | undefined> {
    const queue = (await this.ctx.storage.list({ prefix: PREFIX })) as Map<string, Pending>;
    return [...queue.values()].sort((a, b) => a.due - b.due)[0];
  }

  async #deploy({ id, change, attempts }: Pending) {
    const key = PREFIX + change.repo.toLowerCase();
    let retry: Pending | undefined;
    try {
      await redeployRepo(change, await routerStore(this.env));
    } catch (error) {
      const tried = attempts + 1;
      console.error(JSON.stringify({ repo: change.repo, attempts: tried, error: String(error) }));
      if (tried < MAX_ATTEMPTS) retry = { id, change, attempts: tried, due: Date.now() + retryDelay(tried) };
    }
    // A newer change of the repo may have replaced this one during the deploy.
    if (((await this.ctx.storage.get(key)) as Pending | undefined)?.id !== id) return;
    if (retry) await this.ctx.storage.put(key, retry);
    else await this.ctx.storage.delete(key);
  }
}
