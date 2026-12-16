import { type Claim, type JournalOperation, type Receipt, type WatchedBuild, publication, sourceKey } from "../lib/deployment/protocol.ts";
import { matchesBuild } from "../lib/deployment/builds.ts";
import type { KVNamespace } from "./types.ts";

export type Stored = WatchedBuild & {
  since: number;
  queued?: boolean;
  url?: string;
  retryAt?: number;
  retries?: number;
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

const POLL_MS = 30_000;
export const CLAIM_MS = 10 * 60_000;
export const RETRY_DELAY_MS = 2 * 60_000;
export const watchKey = ({ worker, commit }: WatchedBuild) => `${worker}/${commit}`;
const receiptPrefix = "source:";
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

  async watches() {
    const records = await this.storage.list();
    return [...records].filter(([key]) => !key.startsWith(receiptPrefix)).map(([, value]) => value as Stored);
  }

  async schedule() {
    // Accept can set an immediate alarm while a poll is waiting on HTTP.
    if (await this.storage.getAlarm() !== null) return;
    const now = Date.now();
    const times = (await this.watches()).map(({ retryAt }) => retryAt && retryAt > now ? retryAt : now + POLL_MS);
    if (times.length) await this.storage.setAlarm(Math.min(...times));
  }

  async #published(build: WatchedBuild, receipt: Receipt | undefined) {
    if (!receipt) return (await this.kv.get(sourceKey(build.worker))) === build.hash;
    return receipt.state !== "deleting" && receipt.source?.hash === build.hash &&
      (receipt.source.kind === "imported" || receipt.source.commit === build.commit);
  }

  async current(build: WatchedBuild) {
    const receipt = await this.read(build.worker);
    return receipt?.state !== "staging" && this.#published(build, receipt);
  }

  async failed(build: WatchedBuild) {
    const saved = await this.read(build.worker);
    // An unpushed intent can still be cancelled, leaving this attempt as the last publication.
    if (!await this.#published(build, saved)) return;
    const source = saved?.source ? { ...saved.source, hash: "" } : { kind: "imported", hash: "" };
    await this.storage.put(key(build.worker), { state: "ready", ...saved, source });
    await this.kv.delete(sourceKey(build.worker));
  }

  async approve({ worker, commit, owner, uuid }: Claim) {
    const receipt = await this.read(worker);
    if (!receipt || receipt.state === "deleting") return;
    if (receipt.state === "staging") return receipt.intent.commit === commit ? "pending" : undefined;
    const source = publication(receipt);
    if (source?.commit !== commit) return;
    const id = `${worker}/${commit}`;
    const watch = await this.storage.get(id) as Stored | undefined;
    if (!watch || !watch.owner || watch.owner !== owner || watch.terminal || watch.retryAt) return;
    if (watch.build) return watch.build === uuid ? source.version : undefined;
    if (Date.now() - watch.since >= CLAIM_MS) return;
    const version = crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    await Promise.all([
      this.storage.put(id, { ...watch, build: uuid }),
      this.storage.put(key(worker), { ...receipt, source: { ...source, version } }),
    ]);
    return version;
  }

  // A build may have claimed the commit while the alarm waited for Cloudflare.
  async update(watch: Stored, patch: Partial<Stored>) {
    const current = await this.storage.get(watchKey(watch)) as Stored | undefined;
    if (!current || current.build !== watch.build) return false;
    await this.storage.put(watchKey(watch), { ...current, ...patch });
    return true;
  }

  async handle(operation: JournalOperation): Promise<Receipt> {
    const worker = "worker" in operation ? operation.worker :
      operation.op === "reserve" ? operation.intent.worker : operation.build.worker;
    const record = key(worker);
    const existing = await this.read(worker);
    const receipt: Receipt = existing ?? { state: "ready" };
    const save = async (next: Receipt) => {
      await this.storage.put(record, next);
      return next;
    };
    if (operation.op === "reserve" || operation.op === "checkIdle" || operation.op === "deleting") {
      const watches = await this.storage.list({ prefix: `${worker}/` }) as Map<string, Stored>;
      for (const watch of watches.values()) {
        if (watch.terminal || watch.retryAt || (watch.owner && !watch.build)) continue;
        if (operation.op === "reserve" || (receipt.state !== "deleting" &&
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
        if (operation.imported !== undefined && !receipt.source) {
          receipt.source = { kind: "imported", hash: operation.imported };
        }
        return save({ ...receipt, pins });
      }
      case "cancel": {
        if (receipt.state !== "staging" || receipt.intent.commit !== operation.commit) throw new Error(`Unexpected start for ${worker}.`);
        const { intent, source, pins } = receipt;
        if (operation.head === intent.previous) return save({ state: "ready", pins, source });
        if (operation.head !== intent.commit) throw new Error(`Unexpected Artifacts main for ${worker}.`);
        return save({ state: "ready", pins, source: { kind: "pushed", hash: "", commit: intent.commit, ref: intent.ref } });
      }
      case "checkIdle":
      case "read":
        return receipt;
      case "reserve":
        if (receipt.state === "deleting") throw new Error(`Removing ${worker}.`);
        return save({ ...receipt, state: "staging", intent: operation.intent });
      case "accept": {
        const { build } = operation;
        const previous = publication(receipt);
        if (receipt.state === "ready" && previous?.commit === build.commit) return receipt;
        if (receipt.state !== "staging" || receipt.intent.commit !== build.commit || receipt.intent.hash !== build.hash) {
          throw new Error(`Unexpected build receipt for ${worker}.`);
        }
        const { hash, commit, ref } = build;
        const next: Receipt = { state: "ready", pins: receipt.pins, source: { kind: "pushed", hash, commit, ref } };
        // The watch, source and alarm must commit in the same storage transaction.
        await Promise.all([
          this.storage.put(watchKey(build), { ...build, since: Date.now() } satisfies Stored),
          build.retried && previous && this.storage.delete(`${worker}/${previous.commit}`),
          this.storage.put(record, next),
          this.storage.setAlarm(Date.now()),
        ]);
        return next;
      }
      case "rejected": {
        const name = `${worker}/${operation.commit}`;
        const watch = await this.storage.get(name) as Stored | undefined;
        if (watch && !watch.build && !watch.terminal) await this.storage.put(name, { ...watch, retryAt: Date.now() + RETRY_DELAY_MS });
        return receipt;
      }
      case "deleting":
        return save({ state: "deleting", pins: receipt.pins, source: receipt.source });
      case "forget": {
        if (!existing) return receipt;
        if (receipt.state !== "deleting") throw new Error(`Cannot forget a live outpost ${worker}.`);
        const watches = await this.storage.list({ prefix: `${worker}/` });
        await this.kv.delete(sourceKey(worker));
        await Promise.all([this.storage.delete(record), ...[...watches.keys()].map((k) => this.storage.delete(k))]);
        return { state: "ready" };
      }
    }
  }
}
