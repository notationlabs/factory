import { type JournalOperation, type Receipt, type Start, type WatchedBuild, sourceKey } from "../lib/deployment/protocol.ts";
import type { KVNamespace } from "./types.ts";

export type Stored = WatchedBuild & {
  since: number;
  url?: string;
  retryAt?: number;
  starting?: Start;
  retried?: boolean;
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

  async adopt(worker: string, hash: string) {
    if (await this.read(worker)) return;
    await this.storage.put(key(worker), { hash });
  }

  async current(build: WatchedBuild) {
    const receipt = await this.read(build.worker);
    if (!receipt) return (await this.kv.get(sourceKey(build.worker))) === build.hash;
    return !receipt.deleting && !receipt.pending && receipt.hash === build.hash &&
      (!receipt.commit || receipt.commit === build.commit);
  }

  async failed(build: WatchedBuild) {
    if (!await this.current(build)) return;
    await this.storage.put(key(build.worker), { hash: "", commit: build.commit });
    await this.kv.delete(sourceKey(build.worker));
  }

  async handle(operation: JournalOperation): Promise<Receipt> {
    const worker = "worker" in operation ? operation.worker :
      operation.op === "reserve" ? operation.intent.worker : operation.build.worker;
    const record = key(worker);
    const receipt = await this.read(worker) ?? { hash: "" };
    switch (operation.op) {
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
        const next = { hash: build.hash, commit: build.commit, queued: build };
        const alarm = await this.storage.getAlarm();
        // The watch, source and alarm must commit in the same storage transaction.
        await Promise.all([
          this.storage.put(watchKey(build), { ...build, since: Date.now() } satisfies Stored),
          this.storage.put(record, next),
          alarm === null && this.storage.setAlarm(Date.now() + POLL_MS),
        ]);
        return next;
      }
      case "reported": {
        if (operation.commit !== receipt.commit) return receipt;
        const { queued: _, ...next } = receipt;
        await this.storage.put(record, next);
        return next;
      }
      case "deleting": {
        if (receipt.pending) throw new Error(`A build handoff for ${worker} has not finished.`);
        const next = { ...receipt, deleting: true };
        await this.storage.put(record, next);
        return next;
      }
      case "forget": {
        const watches = await this.storage.list({ prefix: `${worker}/` });
        await this.kv.delete(sourceKey(worker));
        await Promise.all([this.storage.delete(record), ...[...watches.keys()].map((k) => this.storage.delete(k))]);
        return { hash: "" };
      }
    }
  }
}
