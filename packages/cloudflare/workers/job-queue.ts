import { DurableObject } from "cloudflare:workers";
import {
  advanceJob, signalJob, startJob, type JobRequest, type JobSignal, type JobState, type JobWatch,
} from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const pending = (number: number) => `pending/${String(number).padStart(16, "0")}`;
const issueKey = (request: JobRequest) => `issue/${request.issue.number}/${request.name}`;

// Builder reports and combined test results can exceed the size of a SQLite
// row. For large records, store the parts and their count in the same transaction.
const partSize = 512 * 1024;
const part = (key: string, index: number) => `part/${key}/${index}`;

const load = async <T>(storage: DurableObjectTransaction, key: string, record: T | number): Promise<T> => {
  if (typeof record !== "number") return record;
  const parts = [];
  for (let i = 0; i < record; i++) {
    const text = await storage.get(part(key, i));
    if (typeof text !== "string") throw new Error(`Missing part ${i} of ${key}`);
    parts.push(text);
  }
  return JSON.parse(parts.join(""));
};

const save = async (tx: DurableObjectTransaction, key: string, value?: JobState | JobWatch) => {
  const previous = await tx.get(key);
  const text = value ? JSON.stringify(value) : "";
  const count = text.length > partSize ? Math.ceil(text.length / partSize) : 0;
  if (typeof previous === "number") {
    for (let i = count; i < previous; i++) await tx.delete(part(key, i));
  }
  if (!value) await tx.delete(key);
  else if (!count) await tx.put(key, value);
  else {
    for (let i = 0; i < count; i++) {
      await tx.put(part(key, i), text.slice(i * partSize, (i + 1) * partSize));
    }
    await tx.put(key, count);
  }
};

/** Serializes issues per repository. Only the alarm writes the active job. Runners write separate watches while the alarm awaits RPC. */
export class JobQueue extends DurableObject<RouterEnv> {
  async enqueue(request: JobRequest) {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const key = issueKey(request);
      const delivery = `delivery/${key}/${request.delivery}`;
      if (await tx.get(delivery)) return false;
      // An event ignored during a run must stay a duplicate after that run stops.
      await tx.put(delivery, true);
      const status = await tx.get(key);
      if (status && (status !== "stopped" || request.action !== "labeled")) return false;
      const number = ((await tx.get("tail")) as number ?? 0) + 1;
      await tx.put("tail", number);
      await tx.put(key, "started");
      await save(tx, pending(number), startJob(request));
      if (await tx.getAlarm() === null) await tx.setAlarm(Date.now());
      return true;
    });
  }

  async signal(run: string, event: JobSignal) {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const key = `watch/${run}`;
      const record = await tx.get(key) as JobWatch | number | undefined;
      if (!record) return false;
      const watch = await load(tx, key, record);
      const ended = watch.end;
      if (!signalJob(watch, event, Date.now())) return false;
      if (ended) return true;
      await save(tx, key, watch);
      if (watch.end) await tx.setAlarm(Date.now());
      return true;
    });
  }

  async alarm() {
    const storage = this.ctx.storage;
    const queue = await storage.list({ prefix: "pending/", limit: 1 }) as Map<string, JobState | number>;
    const first = queue.entries().next().value;
    if (!first) return;
    const [key, record] = first;
    // A crash during a remote call must leave a wakeup even after the platform's last automatic retry.
    await storage.setAlarm(Date.now() + 60_000);
    const job = await load(storage, key, record);
    const finished = Boolean(job.outcome);
    const watches = new Map<string, JobWatch>();
    for (const [name, watch] of await storage.list({ prefix: "watch/" })) {
      watches.set(name.slice(6), await load<JobWatch>(storage, name, watch));
    }
    let next: number | "done";
    try {
      next = await advanceJob(job, watches, await routerStore(this.env));
      job.errors = 0;
    } catch (error) {
      console.error(JSON.stringify({ repo: job.repo, issue: job.issue.number, error: String(error) }));
      job.errors++;
      if (job.errors >= 6 && !job.outcome) {
        job.outcome = `Job **${job.name}** stopped after repeated errors. ${String(error).slice(0, 1000)}`;
        job.errors = 0;
      }
      next = Date.now() + Math.min(300_000, 5000 * 2 ** job.errors);
    }
    await storage.transaction(async (tx: DurableObjectTransaction) => {
      const active = new Map(Object.values(job.attempts).map((attempt) => [attempt.id, attempt]));
      // A claim, heartbeat or result may have arrived as an attempt was expiring.
      // Read it on the next tick before replacing that attempt.
      for (const [id, observed] of watches) {
        if (active.has(id) || observed.end) continue;
        const latest = await tx.get(`watch/${id}`) as JobWatch | number | undefined;
        if (latest && (typeof latest === "number" || latest.end || latest.at !== observed.at || latest.claimed !== observed.claimed)) {
          await tx.setAlarm(Date.now());
          return;
        }
      }
      for (const id of watches.keys()) {
        if (!active.has(id) || job.outcome) await save(tx, `watch/${id}`);
      }
      // A new label can arrive while the previous issue notice is in flight.
      if (!finished && job.outcome && !job.merged) await tx.put(issueKey(job), "stopped");
      if (next === "done" || (job.outcome && job.errors >= 6)) {
        // An issue that cannot receive comments must not block every later issue.
        if (next !== "done") await tx.put(`undelivered/${job.branch}`, job.outcome);
        await save(tx, key);
        await tx.setAlarm(Date.now());
        return;
      }
      let wake = next;
      if (!job.outcome) {
        for (const [id, attempt] of active) {
          const name = `watch/${id}`;
          const current = await tx.get(name) as JobWatch | number | undefined;
          if (!current) await tx.put(name, { at: attempt.since });
          else if ((typeof current === "number" || current.end) && !watches.get(id)?.end) wake = Date.now();
        }
      }
      await save(tx, key, job);
      await tx.setAlarm(wake);
    });
  }
}

type DurableObjectTransaction = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
};
