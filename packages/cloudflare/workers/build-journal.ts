import { type Claim, type JournalOperation, type Receipt, type WatchedBuild, sourceKey } from "../lib/deployment/protocol.ts";
import { matchesBuild } from "../lib/deployment/builds.ts";
import type { KVNamespace } from "./types.ts";

export type Stored = WatchedBuild & {
  since: number;
  url?: string;
  retryAt?: number;
  dispatchFailures?: number;
  build?: string;
  terminal?: { state: "success" | "failure" | "cancelled"; url?: string; summary: string };
};

export type BuildStorage = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<unknown>;
  list(options?: { prefix: string }): Promise<Map<string, unknown>>;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
};

export const POLL_MS = 30_000;
export const CLAIM_MS = 10 * 60_000;
export const RETRY_DELAY_MS = 2 * 60_000;
export const watchKey = ({ worker, commit }: WatchedBuild) => `${worker}/${commit}`;
export const receiptPrefix = "source:";
const key = (worker: string) => `${receiptPrefix}${worker}`;

/** BuildWatch owns both sides of the handoff. Its old watch keys and alarms survive the upgrade. */
export class BuildJournal {
  readonly storage: BuildStorage;
  readonly kv: KVNamespace;

  constructor(storage: BuildStorage, kv: KVNamespace) {
    this.storage = storage;
    this.kv = kv;
  }

  async read(worker: string) {
    return (await this.storage.get(key(worker))) as Receipt | undefined;
  }

  async #published(build: WatchedBuild, receipt: Receipt | undefined) {
    if (!receipt) return (await this.kv.get(sourceKey(build.worker))) === build.hash;
    return !receipt.deleting && receipt.hash === build.hash && (!receipt.commit || receipt.commit === build.commit);
  }

  async current(build: WatchedBuild) {
    const receipt = await this.read(build.worker);
    return !receipt?.pending && this.#published(build, receipt);
  }

  async failed(build: WatchedBuild) {
    const saved = await this.read(build.worker);
    // An unpushed intent can still be cancelled, leaving this attempt as the last publication.
    if (!await this.#published(build, saved)) return;
    const { queued: _, ...receipt } = saved ?? { hash: "" };
    await this.storage.put(key(build.worker), { ...receipt, hash: "" });
    await this.kv.delete(sourceKey(build.worker));
  }

  async complete(build: Stored) {
    await this.handle({ op: "reported", worker: build.worker, commit: build.commit });
  }

  async approve({ worker, commit, owner, uuid }: Claim) {
    const receipt = await this.read(worker);
    if (!receipt || receipt.deleting) return;
    if (receipt.pending) return receipt.pending.commit === commit ? "pending" : undefined;
    if (receipt.commit !== commit) return;
    const id = `${worker}/${commit}`;
    const watch = await this.storage.get(id) as Stored | undefined;
    if (!watch || !watch.owner || watch.owner !== owner || watch.terminal || watch.retryAt) return;
    if (watch.build) return watch.build === uuid ? receipt.version : undefined;
    if (Date.now() - watch.since >= CLAIM_MS) return;
    const version = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    await Promise.all([
      this.storage.put(id, { ...watch, build: uuid }),
      this.storage.put(key(worker), { ...receipt, version }),
    ]);
    return version;
  }

  // A build may have claimed the commit while the alarm waited for Cloudflare.
  async save(watch: Stored) {
    const current = await this.storage.get(watchKey(watch)) as Stored | undefined;
    if (!current || current.build !== watch.build) return false;
    await this.storage.put(watchKey(watch), watch);
    return true;
  }

  async handle(operation: JournalOperation): Promise<Receipt> {
    const worker = "worker" in operation ? operation.worker :
      operation.op === "reserve" ? operation.intent.worker : operation.build.worker;
    const record = key(worker);
    const existing = await this.read(worker);
    const receipt = existing ?? { hash: "" };
    if (operation.op === "reserve" || operation.op === "checkIdle" || operation.op === "deleting") {
      const watches = await this.storage.list({ prefix: `${worker}/` }) as Map<string, Stored>;
      for (const watch of watches.values()) {
        if (watch.terminal || watch.retryAt || (watch.owner && !watch.build)) continue;
        if (operation.op === "reserve" || (!receipt.deleting &&
          !operation.builds.some((build) => build.status === "stopped" && matchesBuild(build, watch)))) {
          throw new Error(`Waiting for the build of ${worker} to stop.`);
        }
      }
    }
    switch (operation.op) {
      case "pin": {
        const pins = { ...receipt.pins };
        for (const [name, value] of Object.entries(operation.pins)) {
          if (value === undefined) continue;
          const old = pins[name as keyof typeof pins];
          if (!value || (old && old !== value)) throw new Error(`Conflicting ${name} for ${worker}.`);
          Object.assign(pins, { [name]: value });
        }
        const next = { ...receipt, pins };
        if (operation.imported !== undefined && receipt.imported === undefined) {
          next.imported = operation.imported;
          if (!existing) next.hash = operation.imported;
        }
        await this.storage.put(record, next);
        return next;
      }
      case "cancel": {
        if (receipt.pending?.commit !== operation.commit) throw new Error(`Unexpected start for ${worker}.`);
        const { pending, ...last } = receipt;
        if (operation.head !== pending.commit) {
          if (operation.head !== pending.previous) throw new Error(`Unexpected Artifacts main for ${worker}.`);
          await this.storage.put(record, last);
          return last;
        }
        const { queued: _, ...rest } = last;
        const next = { ...rest, hash: "", commit: pending.commit };
        await this.storage.put(record, next);
        return next;
      }
      case "checkIdle":
      case "read":
        return receipt;
      case "reserve": {
        if (receipt.deleting) throw new Error(`Removing ${worker}.`);
        const next = { ...receipt, pending: operation.intent };
        await this.storage.put(record, next);
        return next;
      }
      case "accept": {
        const { build } = operation;
        if (receipt.commit === build.commit && !receipt.pending) return receipt;
        if (receipt.deleting || receipt.pending?.commit !== build.commit || receipt.pending.hash !== build.hash) {
          throw new Error(`Unexpected build receipt for ${worker}.`);
        }
        const { pending: _, version, ...rest } = receipt;
        const next = { ...rest, hash: build.hash, commit: build.commit, queued: build };
        const alarm = await this.storage.getAlarm();
        // The watch, source and alarm must commit in the same storage transaction.
        await Promise.all([
          this.storage.put(watchKey(build), { ...build, since: Date.now() } satisfies Stored),
          build.retried && receipt.commit && this.storage.delete(`${worker}/${receipt.commit}`),
          this.storage.put(record, next),
          alarm === null && this.storage.setAlarm(Date.now() + POLL_MS),
        ]);
        return next;
      }
      case "rejected": {
        const name = `${worker}/${operation.commit}`;
        const watch = await this.storage.get(name) as Stored | undefined;
        if (watch && !watch.build && !watch.terminal) await this.storage.put(name, { ...watch, retryAt: Date.now() + RETRY_DELAY_MS });
        return receipt;
      }
      case "reported": {
        if (operation.commit !== receipt.commit) return receipt;
        const { queued: _, ...next } = receipt;
        await this.storage.put(record, next);
        return next;
      }
      case "deleting": {
        const { pending, ...rest } = receipt;
        const next = { ...rest, deleting: true };
        await this.storage.put(record, next);
        return next;
      }
      case "forget": {
        if (!existing) return receipt;
        if (!receipt.deleting) throw new Error(`Cannot forget a live outpost ${worker}.`);
        const watches = await this.storage.list({ prefix: `${worker}/` });
        await this.kv.delete(sourceKey(worker));
        await Promise.all([this.storage.delete(record), ...[...watches.keys()].map((k) => this.storage.delete(k))]);
        return { hash: "" };
      }
    }
  }
}
