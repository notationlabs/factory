import { outpostKey } from "@notation/factory/router";
import {
  type Deployment, type Outpost, type Target, type WatchedBuild, outpostWorkerName, sourceKey, workersKey,
} from "../lib/deployment/protocol.ts";
import type { KVNamespace } from "./types.ts";

type Storage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<unknown>;
  delete(key: string): Promise<unknown>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
};
type Entry = { repo: string; managed: boolean; workers?: Outpost[] };
type Run = (job: Deployment) => Promise<WatchedBuild[]>;
type Adopt = (worker: string, hash: string) => Promise<void>;
const prefix = "repo/";
const key = (repo: string) => prefix + repo.toLowerCase();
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
    if (pinned && pinned !== scope) throw new Error("The outpost store or hub identity changed. Restore it before continuing.");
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
        if (!repo || await this.storage.get(key(repo)) || await this.storage.get(`removed/${repo}`)) continue;
        await this.storage.put(key(repo), { repo, managed: false });
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  async adopt(target: Target, repo: string, run: Run, seed: Adopt) {
    const previous = await this.storage.get(key(repo)) as Entry | undefined;
    if (previous?.managed) return;
    const tracked: Outpost[] = [];
    const workers = await this.kv.get(workersKey(repo), "json");
    if (!workers && previous) throw new Error(`Missing Worker inventory for ${repo}.`);
    if (workers && !await this.storage.get(`removed/${repo.toLowerCase()}`)) {
      if (typeof workers !== "object" || Array.isArray(workers)) throw new Error(`Invalid Worker inventory for ${repo}.`);
      const inventory = [];
      for (const [container, worker] of Object.entries(workers)) {
        if (worker !== await outpostWorkerName(target, repo, container)) throw new Error(`Invalid Worker name for ${repo}/${container}.`);
        const hash = await this.kv.get(sourceKey(worker)) ?? "";
        if (hash && !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid source hash for ${worker}.`);
        inventory.push({ worker, container, hash });
        tracked.push({ worker, container });
      }
      await this.storage.put(key(repo), { repo, managed: false });
      await run({ action: "adopt", repo, target, inventory });
      for (const unit of inventory) await seed(unit.worker, unit.hash);
    }
    // Repeating the import before this write is safe. Only a managed repo can reconcile or sweep.
    await this.storage.put(key(repo), { repo, managed: true, workers: tracked });
  }

  async deploy(job: Extract<Deployment, { action: "deploy" }>, run: Run) {
    const { repo, sources } = job;
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (!entry?.managed) throw new Error(`Adopt ${repo} before deploying it.`);
    const workers = sources.map(({ worker, container }) => ({ worker, container }));
    const tracked = entry.workers ?? [];
    const all = new Map([...tracked, ...workers].map((item) => [item.worker, item]));
    await this.storage.put(key(repo), { ...entry, workers: [...all.values()] });
    const builds = await run({ ...job, tracked });
    await this.storage.put(key(repo), { ...entry, workers });
    return builds;
  }

  async remove(target: Target, repo: string, run: Run) {
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (!entry?.managed) throw new Error(`Adopt ${repo} before removing it.`);
    await run({ action: "destroy", repo, target, tracked: entry.workers });
    await Promise.all([workersKey(repo), outpostKey(repo), filesKey(repo)].map((name) => this.kv.delete(name)));
    // A stale KV listing must not resurrect an already removed legacy inventory.
    await this.storage.put(`removed/${repo.toLowerCase()}`, true);
    await this.storage.delete(key(repo));
  }

  /** Each signed hub request handles at most one repo, including during a resumed teardown. */
  async step(action: "adopt" | "destroy", target: Target, run: Run, seed: Adopt) {
    if (action === "destroy") await this.storage.put("draining", true);
    await this.discover();
    const entries = [...(await this.storage.list({ prefix })).values()] as Entry[];
    const legacy = entries.find((entry) => !entry.managed);
    if (legacy) {
      await this.adopt(target, legacy.repo, run, seed);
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
