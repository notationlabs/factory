import { outpostKey } from "@notation/factory/router";
import {
  type Deployment, DeploymentRejected, type Outpost, type Target, type WatchedBuild, outpostWorkerName, sourceKey, workersKey,
} from "../lib/deployment/protocol.ts";
import type { KVNamespace } from "./types.ts";

type Storage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
};
type Inventory = Extract<Deployment, { action: "adopt" }>["inventory"];
type Entry = { repo: string; workers?: Outpost[] } & (
  | { state: "discovered" | "deploying" | "ready" }
  | { state: "importing"; inventory: Inventory }
);
type Run = (job: Deployment) => Promise<WatchedBuild[]>;
const prefix = "repo/";
const key = (repo: string) => prefix + repo.toLowerCase();
// A deleted inventory can remain visible in KV after its repo has been removed.
const imported = (repo: string) => `imported/${repo.toLowerCase()}`;
export const filesKey = (repo: string) => `outpost-files/${repo.toLowerCase()}`;

/** The deployment object's index includes repos that failed before the router could write a deploy log. */
export class OutpostIndex {
  readonly storage: Storage;
  readonly kv: KVNamespace;

  constructor(storage: Storage, kv: KVNamespace) {
    this.storage = storage;
    this.kv = kv;
  }

  async pin(target: Target, url: string) {
    const scope = JSON.stringify([url, target.accountId, target.namespace, target.prefix]);
    const pinned = await this.storage.get("scope");
    if (pinned && pinned !== scope) throw new DeploymentRejected("The outpost store or hub identity changed. Restore it before continuing.");
    if (!pinned) await this.storage.put("scope", scope);
  }

  async repos() {
    return [...(await this.storage.list({ prefix })).keys()].map((name) => name.slice(prefix.length));
  }

  async discover() {
    const prefix = workersKey("");
    let cursor: string | undefined;
    do {
      const page = await this.kv.list({ prefix, cursor });
      for (const { name } of page.keys) {
        const repo = name.slice(prefix.length);
        if (!repo || await this.storage.get(imported(repo))) continue;
        const entry = await this.storage.get(key(repo)) as Entry | undefined;
        if (entry?.state === "importing" || entry?.state === "discovered") continue;
        await this.storage.put(key(repo), { repo, ...entry, state: "discovered" });
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  async adopt(target: Target, repo: string, run: Run) {
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (entry?.state === "ready") return;
    const prior = await this.storage.get(imported(repo));
    const workers = prior ? null : await this.kv.get(workersKey(repo), "json");
    if (workers === null) {
      if (entry?.state === "discovered" || entry?.state === "importing") throw new Error(`Missing Worker inventory for ${repo}.`);
      if (!entry) await this.storage.put(key(repo), { repo, state: "deploying" });
      return;
    }
    if (typeof workers !== "object" || Array.isArray(workers)) throw new DeploymentRejected(`Invalid Worker inventory for ${repo}.`);
    const byContainer = new Map(Object.entries(workers));
    const tracked: Outpost[] = [];
    for (const [container, worker] of byContainer) {
      if (worker !== await outpostWorkerName(target, repo, container)) throw new DeploymentRejected(`Invalid Worker name for ${repo}/${container}.`);
      tracked.push({ worker, container });
    }
    if (entry?.workers && (entry.workers.length !== tracked.length ||
      entry.workers.some(({ container, worker }) => byContainer.get(container) !== worker))) {
      throw new DeploymentRejected(`Conflicting Worker inventory for ${repo}.`);
    }

    // A legacy build may clear its hash while an interrupted import is being retried.
    let inventory: Inventory;
    if (entry?.state === "importing") {
      inventory = entry.inventory;
    } else {
      inventory = [];
      for (const { worker, container } of tracked) {
        const hash = await this.kv.get(sourceKey(worker)) ?? "";
        if (hash && !/^[a-f0-9]{64}$/.test(hash)) throw new DeploymentRejected(`Invalid source hash for ${worker}.`);
        inventory.push({ worker, container, hash });
      }
      await this.storage.put(key(repo), { repo, state: "importing", workers: tracked, inventory });
    }
    await run({ action: "adopt", repo, target, inventory });
    await Promise.all([
      this.storage.put(key(repo), { repo, state: "ready", workers: tracked }),
      this.storage.put(imported(repo), true),
    ]);
  }

  async #tracked(repo: string) {
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (entry?.state === "ready") return entry.workers;
    if (entry?.state === "deploying" && (await this.storage.get(imported(repo)) || !await this.kv.get(workersKey(repo), "json"))) {
      return entry.workers;
    }
    throw new Error(`Adopt ${repo} before changing it.`);
  }

  async deploy(job: Extract<Deployment, { action: "deploy" }>, run: Run) {
    const { repo, sources } = job;
    const tracked = await this.#tracked(repo) ?? [];
    const workers = sources.map(({ worker, container }) => ({ worker, container }));
    const all = new Map([...tracked, ...workers].map((item) => [item.worker, item]));
    // Keep the attempted names for cleanup. Only a completed deploy proves they entered Notation state.
    await this.storage.put(key(repo), { repo, state: "deploying", workers: [...all.values()] });
    const builds = await run({ ...job, tracked });
    await this.storage.put(key(repo), { repo, state: "ready", workers });
    return builds;
  }

  async remove(target: Target, repo: string, run: Run) {
    const tracked = await this.#tracked(repo);
    await run({ action: "destroy", repo, target, tracked });
    await Promise.all([outpostKey(repo), filesKey(repo)].map((name) => this.kv.delete(name)));
    if (await this.storage.get(imported(repo))) await this.kv.delete(workersKey(repo));
    await this.storage.delete(key(repo));
  }

  /** Each signed hub request handles at most one repo, including during a resumed teardown. */
  async step(action: "adopt" | "destroy", target: Target, run: Run) {
    if (action === "destroy") await this.storage.put("draining", true);
    await this.discover();
    const entries = [...(await this.storage.list({ prefix })).values()] as Entry[];
    const legacy = entries.find(({ state }) => state === "discovered" || state === "importing");
    if (legacy) {
      await this.adopt(target, legacy.repo, run);
      return { done: false, repo: legacy.repo };
    }
    if (action === "destroy" && entries.length) {
      const { repo } = entries[0]!;
      await this.remove(target, repo, run);
      return { done: false, repo };
    }
    if (action === "adopt") await this.storage.delete("draining");
    return { done: true };
  }
}
