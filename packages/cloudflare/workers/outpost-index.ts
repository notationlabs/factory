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
type Entry = {
  repo: string;
  managed: boolean;
  workers?: Outpost[];
  deployed?: boolean;
  verified?: boolean;
  pending?: Extract<Deployment, { action: "adopt" }>["inventory"];
};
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
        if (!repo || await this.storage.get(`removed/${repo.toLowerCase()}`)) continue;
        const entry = await this.storage.get(key(repo)) as Entry | undefined;
        if (entry && (!entry.managed || entry.verified)) continue;
        await this.storage.put(key(repo), { repo, ...entry, managed: false });
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }

  // A negative KV read lets a new repo deploy, but cannot rule out a delayed legacy inventory.
  async #legacy(repo: string, entry?: Entry) {
    if (entry?.verified || await this.storage.get(`removed/${repo.toLowerCase()}`)) return null;
    const workers = await this.kv.get(workersKey(repo), "json");
    if (workers === null) {
      if (entry && !entry.managed) throw new Error(`Missing Worker inventory for ${repo}.`);
      return null;
    }
    if (!entry || entry.managed) await this.storage.put(key(repo), { repo, ...entry, managed: false });
    if (typeof workers !== "object" || Array.isArray(workers)) throw new Error(`Invalid Worker inventory for ${repo}.`);
    return workers;
  }

  async adopt(target: Target, repo: string, run: Run, seed: Adopt) {
    const previous = await this.storage.get(key(repo)) as Entry | undefined;
    const workers = await this.#legacy(repo, previous);
    if (!workers) {
      if (!previous) await this.storage.put(key(repo), { repo, managed: true, workers: [] });
      return;
    }
    const tracked: Outpost[] = [];
    for (const [container, worker] of Object.entries(workers)) {
      if (worker !== await outpostWorkerName(target, repo, container)) throw new Error(`Invalid Worker name for ${repo}/${container}.`);
      tracked.push({ worker, container });
    }
    // Older entries also have an empty workers list after a negative KV read.
    const graph = previous?.deployed || previous?.workers?.length ? previous.workers : undefined;
    const owned = previous?.pending ?? graph;
    if (owned) {
      const names = new Map(tracked.map(({ container, worker }) => [container, worker]));
      if (owned.length !== names.size || owned.some(({ container, worker }) => names.get(container) !== worker)) {
        throw new Error(`Conflicting Worker inventory for ${repo}.`);
      }
      if (previous?.deployed && !previous.pending) {
        await this.storage.put(key(repo), { ...previous, managed: true, verified: true });
        return;
      }
    }
    // A failed legacy build can clear its KV hash after Notation records the import.
    const inventory = previous?.pending ?? [];
    if (!previous?.pending) {
      for (const { worker, container } of tracked) {
        const hash = await this.kv.get(sourceKey(worker)) ?? "";
        if (hash && !/^[a-f0-9]{64}$/.test(hash)) throw new Error(`Invalid source hash for ${worker}.`);
        inventory.push({ worker, container, hash });
      }
      await this.storage.put(key(repo), { repo, managed: false, pending: inventory });
    }
    await run({ action: "adopt", repo, target, inventory });
    for (const unit of inventory) await seed(unit.worker, unit.hash);
    await this.storage.put(key(repo), { repo, managed: true, verified: true, workers: tracked });
  }

  async deploy(job: Extract<Deployment, { action: "deploy" }>, run: Run) {
    const { repo, sources } = job;
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (!entry?.managed || await this.#legacy(repo, entry)) throw new Error(`Adopt ${repo} before deploying it.`);
    const workers = sources.map(({ worker, container }) => ({ worker, container }));
    const tracked = entry.workers ?? [];
    const all = new Map([...tracked, ...workers].map((item) => [item.worker, item]));
    // Keep the attempted names for cleanup. Only a completed deploy proves they entered Notation state.
    await this.storage.put(key(repo), { ...entry, deployed: false, workers: [...all.values()] });
    const builds = await run({ ...job, tracked });
    await this.storage.put(key(repo), { ...entry, deployed: true, workers });
    return builds;
  }

  async remove(target: Target, repo: string, run: Run) {
    const entry = await this.storage.get(key(repo)) as Entry | undefined;
    if (!entry?.managed || await this.#legacy(repo, entry)) throw new Error(`Adopt ${repo} before removing it.`);
    await run({ action: "destroy", repo, target, tracked: entry.workers });
    await Promise.all([outpostKey(repo), filesKey(repo)].map((name) => this.kv.delete(name)));
    // Never erase or suppress an inventory we haven't seen.
    if (entry.verified) {
      await this.kv.delete(workersKey(repo));
      await this.storage.put(`removed/${repo.toLowerCase()}`, true);
    }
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
