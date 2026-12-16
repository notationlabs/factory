import { type JournalOperation, type Receipt, type Start, type WatchedBuild, sourceKey } from "../lib/deployment/protocol.ts";
import { matchesBuild, recoverStart } from "../lib/deployment/builds.ts";
import type { KVNamespace } from "./types.ts";

export type Stored = WatchedBuild & {
  since: number;
  url?: string;
  retryAt?: number;
  starting?: Start;
  retried?: boolean;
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
    await this.storage.put(key(build.worker), { ...receipt, hash: "", commit: build.commit });
    await this.kv.delete(sourceKey(build.worker));
  }

  async complete(build: Stored) {
    await this.handle({ op: "reported", worker: build.worker, commit: build.commit });
  }

  async beginRetry(build: Stored) {
    const watch = await this.storage.get(watchKey(build)) as Stored | undefined;
    if (!watch || watch.starting || watch.retried || !await this.current(build)) return false;
    const pins = (await this.read(build.worker))?.pins;
    if (pins && (pins.repoId !== build.repoId || pins.tag !== build.tag || pins.trigger !== build.trigger)) {
      throw new Error(`The retry target for ${build.worker} changed.`);
    }
    await this.storage.put(watchKey(build), build);
    return true;
  }

  /** An operator can resolve the start while an alarm waits for Cloudflare. Only the first result applies. */
  async finishRetry(build: Stored, uuid?: string, retryUrl?: string) {
    const name = watchKey(build);
    const watch = await this.storage.get(name) as Stored | undefined;
    if (!watch?.starting) return false;
    const { starting, retryAt, url, ...rest } = watch;
    const next = { ...rest, retried: true, ...(uuid ? { build: uuid, since: Date.now(), url: retryUrl } : { url }) };
    const alarm = await this.storage.getAlarm();
    await Promise.all([
      this.storage.put(name, next),
      alarm === null && this.storage.setAlarm(Date.now() + POLL_MS),
    ]);
    return true;
  }

  async handle(operation: JournalOperation): Promise<Receipt> {
    const worker = "worker" in operation ? operation.worker :
      operation.op === "reserve" ? operation.intent.worker : operation.build.worker;
    const record = key(worker);
    const existing = await this.read(worker);
    const receipt = existing ?? { hash: "" };
    if (["reserve", "checkIdle", "deleting", "forget"].includes(operation.op)) {
      const watches = await this.storage.list({ prefix: `${worker}/` }) as Map<string, Stored>;
      for (const watch of watches.values()) {
        if (watch.starting) throw new Error(`A retry for ${worker} has not finished starting.`);
        if (!receipt.deleting && (operation.op === "checkIdle" || operation.op === "deleting") &&
          !operation.builds.some((build) => build.status === "stopped" && matchesBuild(build, watch))) {
          throw new Error(`Waiting for the build of ${worker} to stop before removing it.`);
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
        const next = { ...receipt, pins, creating: operation.creating };
        if (operation.imported !== undefined && receipt.imported === undefined) {
          next.imported = operation.imported;
          if (!existing) next.hash = operation.imported;
        }
        await this.storage.put(record, next);
        return next;
      }
      case "confirmRetry":
      case "cancelRetry": {
        const name = `${worker}/${operation.commit}`;
        const watch = await this.storage.get(name) as Stored | undefined;
        if (!watch?.starting || watch.trigger !== operation.trigger || watch.repoId !== operation.repoId ||
          watch.tag !== operation.tag || !await this.current(watch)) {
          throw new Error(`Cannot verify the interrupted retry for ${worker}.`);
        }
        if (operation.op === "confirmRetry") {
          const uuid = recoverStart([operation.build], watch.starting, operation.trigger, operation.commit);
          await this.finishRetry(watch, uuid);
        } else if (Date.now() - watch.starting.since < 300_000 || operation.builds.some((id) => !watch.starting!.before.includes(id))) {
          throw new Error(`Cannot rule out a retry for ${worker}.`);
        } else {
          await this.finishRetry(watch);
        }
        return receipt;
      }
      case "cancel": {
        if (receipt.pending?.commit !== operation.commit) throw new Error(`Unexpected start for ${worker}.`);
        const { pending, ...last } = receipt;
        if (operation.head !== pending.commit) {
          if (pending.starting || operation.head !== pending.previous) throw new Error(`Unexpected Artifacts main for ${worker}.`);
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
        if (receipt.pins?.trigger && receipt.pins.trigger !== build.trigger) throw new Error(`Unexpected trigger for ${worker}.`);
        const { pending: _, ...rest } = receipt;
        const next = { ...rest, hash: build.hash, commit: build.commit, queued: build };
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
