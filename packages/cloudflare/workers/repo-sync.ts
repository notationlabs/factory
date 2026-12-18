import { DurableObject } from "cloudflare:workers";
import { redeployRepo, type SourceChange } from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const PENDING = "pending";

/** How many times a change is tried. With the delays below, the tries are spread over about an hour. */
const MAX_ATTEMPTS = 8;

/** The delay doubles with each try, up to 15 minutes. Up to 50% is added at random, so that repos that hit Cloudflare's rate limit together don't retry together. */
const retryDelay = (attempts: number) => Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000) * (1 + Math.random() / 2);

type Pending = { id: string; change: SourceChange; attempts: number };

/**
 * Deploys a repo's outpost, and retries a deploy that fails. It deploys in an
 * alarm, so that no request's time limit cuts the deploy off. The router
 * hosts one object for each repo.
 */
export class RepoSync extends DurableObject<RouterEnv> {
  /** Queues `change`. It replaces any earlier change that's still waiting or being retried. */
  async start(change: SourceChange) {
    await this.ctx.storage.put(PENDING, { id: crypto.randomUUID(), change, attempts: 0 } satisfies Pending);
    await this.ctx.storage.setAlarm(Date.now());
  }

  async alarm() {
    const pending = (await this.ctx.storage.get(PENDING)) as Pending | undefined;
    if (!pending) return;
    const attempts = pending.attempts + 1;
    let failed = false;
    try {
      await redeployRepo(pending.change, await routerStore(this.env));
    } catch (error) {
      failed = true;
      console.error(JSON.stringify({ repo: pending.change.repo, attempts, error: String(error) }));
    }
    // A newer change may have replaced this one during the deploy, and set its own alarm.
    if (((await this.ctx.storage.get(PENDING)) as Pending | undefined)?.id !== pending.id) return;
    if (failed && attempts < MAX_ATTEMPTS) {
      await this.ctx.storage.put(PENDING, { ...pending, attempts });
      await this.ctx.storage.setAlarm(Date.now() + retryDelay(attempts));
    } else {
      await this.ctx.storage.delete(PENDING);
    }
  }
}
