import { DurableObject } from "cloudflare:workers";
import type { Program } from "@notation/factory/deployer";
import {
  advanceJob, continueJob, grantLocks, hasMerged, holdJob, isDue, jobActivity, jobAttempts, retryDelay, signalJob, startJob,
  isOldJob, type JobRequest, type JobSignal, type JobState, type JobWatch, type NewJob, type OldJob, type PausedJob,
  type PauseRequest, readOldJob,
  type RouterStore, startOldJob,
} from "@notation/factory/router";
import { sha256 } from "../lib/sha256.ts";
import { routerStore, type RouterEnv } from "./router-store.ts";

/** A job in storage. Jobs that were queued from the same config share the record of their program. */
type SavedJob = JobState & { program: string };

const pending = (number: number) => `pending/${String(number).padStart(16, "0")}`;
const issueKey = (request: JobRequest) => `issue/${request.issue.number}/${request.name}`;
/** The key of a pause. It covers a repo or one of its issues, and all jobs or those of one name. A job's name can't be `*`. */
const pauseKey = (issue?: number, job = "*") => `paused/${issue === undefined ? "repo" : `issue/${issue}`}/${job}`;
const programKey = (hash: string) => `program/${hash}`;
/** A key for each job that uses a program, so that the last one deletes it. */
const programUse = (hash: string, job = "") => `program-use/${hash}/${job}`;

/** How many jobs an alarm advances. The next alarm runs at once if there are more. */
const MAX_ADVANCED = 20;
const MAX_NOTICE_ERRORS = 6;
/** A job has to outlast an outage of the deployer. With the delays between the tries, these take over an hour. */
const MAX_ERRORS = 20;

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

/** Whether a person has paused the job. It reads only the keys that can match, since closed issues can leave theirs behind. */
const isPaused = async (storage: Pick<DurableObjectTransaction, "get">, { issue, name }: Pick<JobRequest, "issue" | "name">) => {
  const keys = [pauseKey(), pauseKey(undefined, name), pauseKey(issue.number), pauseKey(issue.number, name)];
  return (await Promise.all(keys.map((key) => storage.get(key)))).some(Boolean);
};

const save = async (tx: DurableObjectTransaction, key: string, value?: SavedJob | OldJob | JobWatch | Program) => {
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

const saveProgram = async (tx: DurableObjectTransaction, hash: string, program: Program, job: string) => {
  if (!await tx.get(programKey(hash))) await save(tx, programKey(hash), program);
  await tx.put(programUse(hash, job), true);
};

/** Deletes the program if no other job uses it. */
const dropProgram = async (tx: DurableObjectTransaction, hash: string, job: string) => {
  await tx.delete(programUse(hash, job));
  if (!(await tx.list({ prefix: programUse(hash), limit: 1 })).size) await save(tx, programKey(hash));
};

/**
 * Runs the jobs of a repository. Only the alarm writes the jobs. Runners write separate watches while the alarm awaits
 * RPC. Jobs run at the same time, and take turns only where their workflows use locks.
 */
export class JobQueue extends DurableObject<RouterEnv> {
  async enqueue({ program, workflow, startPaused, ...request }: NewJob) {
    const hash = program && await sha256(JSON.stringify(program));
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
      if (startPaused) await tx.put(pauseKey(request.issue.number, request.name), Date.now());
      if (hash) {
        await saveProgram(tx, hash, program, pending(number));
        await save(tx, pending(number), { ...startJob(request), program: hash });
      } else {
        // The router is still from version 0.14. The alarm turns the job into today's form.
        await save(tx, pending(number), startOldJob({ ...request, workflow }));
      }
      // Other jobs may be running, with the alarm set for later.
      await tx.setAlarm(Date.now());
      return true;
    });
  }

  async pause({ paused, issue, job: name, delivery }: PauseRequest): Promise<PausedJob[] | undefined> {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const key = pauseKey(issue, name);
      if (delivery) {
        const seen = `pause-delivery/${paused}/${key}/${delivery}`;
        if (await tx.get(seen)) return undefined;
        await tx.put(seen, true);
      }
      if (paused) {
        if (!await tx.get(key)) await tx.put(key, Date.now());
      } else if (name) await tx.delete(key);
      // Without a name, it resumes the jobs that were paused by name too.
      else for (const each of (await tx.list({ prefix: pauseKey(issue, "") })).keys()) await tx.delete(each);
      const jobs: PausedJob[] = [];
      for (const [each, record] of await tx.list({ prefix: "pending/" }) as Map<string, SavedJob | OldJob | number>) {
        const job = await load<SavedJob | OldJob>(tx, each, record);
        if (job.outcome || (issue !== undefined && job.issue.number !== issue) || (name && job.name !== name)) continue;
        let activity: ReturnType<typeof jobActivity> = { running: [], locks: [] };
        if (!isOldJob(job)) {
          const watches = new Map<string, JobWatch>();
          for (const { id } of jobAttempts(job)) {
            const watch = await tx.get(`watch/${id}`) as JobWatch | number | undefined;
            if (watch) watches.set(id, await load(tx, `watch/${id}`, watch));
          }
          activity = jobActivity(job, watches);
        }
        jobs.push({ issue: job.issue.number, name: job.name, paused: await isPaused(tx, job), ...activity });
      }
      await tx.setAlarm(Date.now());
      return jobs;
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
    const records = await storage.list({ prefix: "pending/" }) as Map<string, SavedJob | OldJob | number>;
    if (!records.size) return;
    // A crash during a remote call must leave a wakeup even after the platform's last automatic retry.
    const fallback = Date.now() + 60_000;
    await storage.setAlarm(fallback);
    const store = await routerStore(this.env);
    const queue: Queued[] = [];
    for (const [key, record] of records) {
      const job = await load<SavedJob | OldJob>(storage, key, record);
      try {
        const current = isOldJob(job) ? await this.upgrade(key, job, store) : job;
        queue.push({ key, job: current, paused: !current.outcome && await isPaused(storage, current) });
      } catch (error) {
        // The next alarm tries again. The jobs behind this one don't wait for it.
        console.error(JSON.stringify({ repo: job.repo, issue: job.issue.number, upgrade: "failed", error: String(error) }));
      }
    }
    const watches = new Map<string, JobWatch>();
    for (const [name, watch] of await storage.list({ prefix: "watch/" })) {
      watches.set(name.slice(6), await load<JobWatch>(storage, name, watch));
    }
    const now = Date.now();
    // Before the locks are granted, since a job that hasn't started any work gives its locks back.
    for (const queued of queue) {
      if (queued.paused && queued.job.paused === undefined) await this.hold(queued, watches, now);
    }
    grantLocks(queue.map(({ job }) => job), now);
    const due = queue.filter(({ job, paused }) => isDue(job, watches, now, paused));
    let wake = Math.min(...queue.filter((queued) => !due.includes(queued)).map(({ job }) => job.wake ?? Infinity));
    const steps = due.slice(0, MAX_ADVANCED).map((queued) => this.advance(queued, watches, store, now));
    if (due.length > steps.length) wake = now;
    if (queue.length < records.size) wake = Math.min(wake, fallback);
    for (const step of steps) wake = Math.min(wake, await this.checkpoint(await step));
    await storage.transaction(async (tx: DurableObjectTransaction) => {
      // A result or a new job may have set an earlier alarm in the meantime.
      const set = await tx.getAlarm();
      if (Number.isFinite(wake)) await tx.setAlarm(set === null || set === fallback ? wake : Math.min(set, wake));
      // All of the jobs are paused, and have no runners.
      else if (set === fallback) await tx.deleteAlarm();
    });
  }

  /** Pauses a job in storage, unless a runner has claimed or ended an attempt since the alarm read it. */
  private async hold(queued: Queued, all: Map<string, JobWatch>, now: number) {
    const job = structuredClone(queued.job);
    const attempts = jobAttempts(job);
    holdJob(job, all, now);
    const kept = new Set(jobAttempts(job).map(({ id }) => id));
    const held = await this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      for (const { id } of attempts) {
        if (kept.has(id)) continue;
        const watch = await tx.get(`watch/${id}`) as JobWatch | number | undefined;
        if (typeof watch === "number" || watch?.claimed || watch?.end) return false;
        await tx.delete(`watch/${id}`);
      }
      await save(tx, queued.key, job);
      return true;
    });
    // Otherwise the job goes on for this alarm. Its live checks stop it from starting a step, and the next alarm pauses it.
    if (held) queued.job = job;
  }

  /** Saves a job from version 0.14 in today's form. */
  private async upgrade(key: string, old: OldJob, store: RouterStore): Promise<SavedJob> {
    const upgraded = await readOldJob(old, (...workflow) => {
      if (!store.deployer?.savedJobProgram) throw new Error("The hub's deployer can't continue jobs from version 0.14.");
      return store.deployer.savedJobProgram(...workflow);
    });
    const { program } = upgraded;
    const hash = await sha256(JSON.stringify(program));
    const job = { ...upgraded.job, program: hash };
    await this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      await saveProgram(tx, hash, program, key);
      await save(tx, key, job);
    });
    return job;
  }

  /** Makes the job's remote calls. It doesn't throw, so that an error of a job doesn't hold up the others. */
  private async advance({ key, job, paused }: Queued, all: Map<string, JobWatch>, store: RouterStore, now: number): Promise<Step> {
    const ended = Boolean(job.outcome);
    const watches = new Map(jobAttempts(job).flatMap(({ id }) => {
      const watch = all.get(id);
      return watch ? [[id, watch] as const] : [];
    }));
    const step = { key, job, paused, watches, ended };
    try {
      if (job.paused !== undefined && !paused && !ended) {
        const program = await continueJob(job, watches, store, now);
        job.errors = 0;
        return { ...step, next: now, program };
      }
      const name = programKey(job.program);
      const program = await load<Program>(this.ctx.storage, name, await this.ctx.storage.get(name));
      const next = await advanceJob(job, program, watches, store, now, () => isPaused(this.ctx.storage, job));
      job.errors = 0;
      return { ...step, next };
    } catch (error) {
      console.error(JSON.stringify({ repo: job.repo, issue: job.issue.number, error: String(error) }));
      job.errors++;
      if (job.errors >= MAX_ERRORS && !job.outcome) {
        job.outcome = `Job **${job.name}** stopped after repeated errors. ${String(error).slice(0, 1000)}`;
        job.errors = 0;
      }
      return { ...step, next: Date.now() + retryDelay(job.errors) };
    }
  }

  /** Saves the job after a step, and returns when the queue has to run again for it. */
  private async checkpoint({ key, job, watches, ended, next, program }: Step): Promise<number> {
    return this.ctx.storage.transaction(async (tx: DurableObjectTransaction) => {
      const active = new Map(jobAttempts(job).map((attempt) => [attempt.id, attempt]));
      // A claim, heartbeat or result may have arrived as an attempt was expiring.
      // Read it on the next tick before replacing that attempt.
      for (const [id, observed] of watches) {
        if (active.has(id) || observed.end) continue;
        const latest = await tx.get(`watch/${id}`) as JobWatch | number | undefined;
        if (latest && (typeof latest === "number" || latest.end || latest.at !== observed.at || latest.claimed !== observed.claimed)) {
          return Date.now();
        }
      }
      for (const id of watches.keys()) {
        if (!active.has(id)) await save(tx, `watch/${id}`);
      }
      // A new label can arrive while the previous issue notice is in flight.
      if (!ended && job.outcome && !hasMerged(job)) await tx.put(issueKey(job), "stopped");
      if (next === "done" || (job.outcome && job.errors >= MAX_NOTICE_ERRORS)) {
        // An issue that cannot receive comments must not block every later issue.
        if (next !== "done") await tx.put(`undelivered/${job.branch}`, job.outcome);
        await save(tx, key);
        await dropProgram(tx, job.program, key);
        return Date.now();
      }
      const hash = program && await sha256(JSON.stringify(program));
      if (hash && hash !== job.program) {
        await saveProgram(tx, hash, program, key);
        await dropProgram(tx, job.program, key);
        job.program = hash;
      }
      job.wake = next;
      for (const [id, attempt] of active) {
        const name = `watch/${id}`;
        const current = await tx.get(name) as JobWatch | number | undefined;
        if (!current) await tx.put(name, { at: attempt.since });
        else if ((typeof current === "number" || current.end) && !watches.get(id)?.end) job.wake = Date.now();
      }
      const wake = job.wake;
      // JSON has no `Infinity`, so a paused job that waits for nothing has no `wake`.
      if (wake === Infinity) delete job.wake;
      await save(tx, key, job);
      return wake;
    });
  }
}

type Queued = { key: string; job: SavedJob; /** Whether a person has paused it. The job's own `paused` follows. */ paused: boolean };
type Step = Queued & {
  /** The watches that the step saw. */
  watches: Map<string, JobWatch>;
  /** Whether the job had its outcome before the step. */
  ended: boolean;
  next: number | "done";
  /** The program that replaces the job's own. */
  program?: Program;
};

type DurableObjectTransaction = {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options: { prefix: string; limit?: number }): Promise<Map<string, unknown>>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
  deleteAlarm(): Promise<void>;
};
