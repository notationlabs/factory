import { DurableObject } from "cloudflare:workers";
import {
  advanceJob, signalJob, startJob, type JobRequest, type JobSignal, type JobState, type JobWatch,
} from "@notation/factory/router";
import { routerStore, type RouterEnv } from "./router-store.ts";

const pending = (number: number) => `pending/${String(number).padStart(16, "0")}`;

/** Serializes issues per repository. Only the alarm writes the active job. Runners write separate watches while the alarm awaits RPC. */
export class JobQueue extends DurableObject<RouterEnv> {
  async enqueue(request: JobRequest) {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const key = `issue/${request.issue.number}/${request.name}`;
      if (await tx.get(key)) return false;
      const number = ((await tx.get("tail")) as number ?? 0) + 1;
      await tx.put("tail", number);
      await tx.put(key, true);
      await tx.put(pending(number), startJob(request));
      if (await tx.getAlarm() === null) await tx.setAlarm(Date.now());
      return true;
    });
  }

  async signal(run: string, event: JobSignal) {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const key = `watch/${run}`;
      const watch = await tx.get(key) as JobWatch | undefined;
      if (!watch || !signalJob(watch, event, Date.now())) return false;
      await tx.put(key, watch);
      if (watch.end) await tx.setAlarm(Date.now());
      return true;
    });
  }

  async alarm() {
    const storage = this.ctx.storage;
    const queue = await storage.list({ prefix: "pending/", limit: 1 }) as Map<string, JobState>;
    const first = queue.entries().next().value;
    if (!first) return;
    const [key, job] = first;
    // A crash during a remote call must leave a wakeup even after the platform's last automatic retry.
    await storage.setAlarm(Date.now() + 60_000);
    const watches = new Map<string, JobWatch>();
    for (const [key, watch] of await storage.list({ prefix: "watch/" })) watches.set(key.slice(6), watch);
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
        const latest = await tx.get(`watch/${id}`) as JobWatch | undefined;
        if (latest && (latest.end || latest.at !== observed.at || latest.claimed !== observed.claimed)) {
          await tx.setAlarm(Date.now());
          return;
        }
      }
      for (const id of watches.keys()) {
        if (!active.has(id) || job.outcome) await tx.delete(`watch/${id}`);
      }
      if (next === "done") {
        await tx.delete(key);
        await tx.setAlarm(Date.now());
        return;
      }
      if (job.outcome && job.errors >= 6) {
        // An issue that cannot receive comments must not block every later issue.
        await tx.delete(key);
        await tx.put(`undelivered/${job.branch}`, job.outcome);
        await tx.setAlarm(Date.now());
        return;
      }
      let wake = next;
      if (!job.outcome) {
        for (const [id, attempt] of active) {
          const name = `watch/${id}`;
          const current = await tx.get(name) as JobWatch | undefined;
          if (!current) await tx.put(name, { at: attempt.since });
          else if (current.end && !watches.get(id)?.end) wake = Date.now();
        }
      }
      await tx.put(key, job);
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
