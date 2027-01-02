import { defineStore, type Draft, type StepRunner } from "@notation/durable";
import * as v from "valibot";

const Base = v.object({ branch: v.string(), sha: v.string() });
const Candidate = v.object({ head: v.string(), pull: v.number(), base: v.string() });

/** What a step made, in the hub's own words. The workflow gets a copy, and refers to it by the ID of its execution. */
const Made = v.variant("kind", [
  v.object({ kind: v.literal("base"), base: Base }),
  v.object({
    kind: v.literal("change"), base: Base, summary: v.string(), date: v.string(),
    /** The run whose files the hub saved. */
    run: v.string(),
    /** The pull request that the agent started from. */
    previous: v.optional(v.object({ candidate: Candidate, branch: v.string() })),
    /** The step that publishes it. Another one can't publish it again. */
    publishedBy: v.optional(v.string()),
  }),
  v.object({
    kind: v.literal("pull"), base: Base, branch: v.string(), candidate: Candidate,
    /** The pull request that the hub itself merged `base` into, without a conflict. No agent or person changed the result. */
    mergedInto: v.optional(v.string()),
  }),
  v.object({ kind: v.literal("review"), commit: v.string(), positive: v.boolean() }),
  v.object({ kind: v.literal("command"), commit: v.string(), positive: v.boolean() }),
  v.object({ kind: v.literal("checks"), commit: v.string(), positive: v.boolean() }),
]);
export type Made = v.InferOutput<typeof Made>;

/** The hub's record of a job. Its ID is the ID of the job's execution. A repo's workflow can't read or write it. */
export const JobRecord = defineStore("factory.job", v.object({
  /** The name that the outpost gave the job. */
  name: v.string(),
  repo: v.string(),
  issue: v.object({ number: v.number(), title: v.string(), body: v.nullable(v.string()) }),
  agents: v.record(v.string(), v.object({ runtime: v.string() })),
  /** The outpost secrets that the job's steps can ask for. */
  secrets: v.array(v.string()),
  /** What `dispatch` needs to start a runner for the job. */
  settings: v.optional(v.any()),
  /** What the steps made, by the IDs of their executions. Durable doesn't keep the order of the entries. */
  made: v.record(v.string(), Made),
  /** The ID of the latest version of each pull request, by its number. */
  pulls: v.record(v.string(), v.string()),
  merged: v.optional(v.string()),
  /** How many steps the workflow has asked for. */
  steps: v.number(),
  /** When the job started, and how long it may work. */
  at: v.number(),
  limitMs: v.number(),
  /** How many of the job's steps wait for something that isn't the job's fault, since when, and how long such waits took before. */
  waits: v.object({ open: v.number(), since: v.number(), total: v.number() }),
  /** How the repo's workflow ended, as its instance says, or why the hub ended the job before that. */
  end: v.optional(v.union([v.object({ error: v.string() }), v.object({ result: v.optional(v.string()) })])),
}), {
  initial: () => ({ name: "", repo: "", issue: { number: 0, title: "", body: null }, agents: {}, secrets: [], made: {}, pulls: {}, steps: 0, at: 0, limitMs: 0, waits: { open: 0, since: 0, total: 0 } }),
});
export type JobState = v.InferOutput<typeof JobRecord.schema>;

/** How long the job can still work. Its waits don't count, and waits at the same time count once. */
export const timeLeft = ({ at, limitMs, waits }: JobState, now: number) => limitMs - ((waits.open ? waits.since : now) - at - waits.total);

/** The jobs of a repo that are running, their pauses and their locks. Its ID is the repo's name in lower case. */
export const RepoQueue = defineStore("factory.queue", v.object({
  /** The pauses, by their `pauseKey`. They also cover jobs that start later. */
  pauses: v.record(v.string(), v.literal(true)),
  /** When the last pause or resume of a key happened. */
  events: v.record(v.string(), v.object({ at: v.number(), paused: v.boolean() })),
  /** The last deliveries that paused or resumed something. */
  seen: v.array(v.string()),
  /** The jobs that are running. A job that isn't here has ended. */
  jobs: v.record(v.string(), v.object({ issue: v.number(), name: v.string() })),
  /** The jobs that have or want each lock, in the order that they asked. */
  locks: v.record(v.string(), v.array(v.object({ id: v.string(), job: v.string(), limit: v.number(), granted: v.boolean() }))),
}), {
  initial: () => ({ pauses: {}, events: {}, seen: [], jobs: {}, locks: {} }),
});
export type QueueState = v.InferOutput<typeof RepoQueue.schema>;

const Report = v.object({
  commit: v.string(),
  verdict: v.optional(v.string()),
  summary: v.optional(v.string()),
  notes: v.optional(v.string()),
  files: v.optional(v.array(v.string())),
  command: v.optional(v.object({ code: v.nullable(v.number()), stdout: v.string(), stderr: v.string() })),
  /** Set when the agent's account ran out. The run then has no result. */
  usageLimit: v.optional(v.object({ resetsAt: v.optional(v.number()) })),
  sessionId: v.optional(v.string()),
});
export type Report = v.InferOutput<typeof Report>;

/** An attempt to run an agent or a command in a container. Its ID is the run's ID. */
export const Run = defineStore("factory.run", v.object({
  job: v.string(),
  repo: v.string(),
  runtime: v.optional(v.string()),
  claimed: v.boolean(),
  /** When the hub last heard from the runner. */
  at: v.number(),
  end: v.optional(v.variant("kind", [
    /** The hub refused the runner's claim, because the job was paused or its account had run out. */
    v.object({ kind: v.literal("refused") }),
    /** With `saved`, the agent was stopped at a time limit, and the next run can go on with its work. */
    v.object({ kind: v.literal("lost"), reason: v.optional(v.string()), saved: v.optional(v.object({ sessionId: v.optional(v.string()) })) }),
    v.object({ kind: v.literal("finished"), report: Report }),
  ])),
}), {
  initial: () => ({ job: "", repo: "", claimed: false, at: 0 }),
});

/** The key of a pause. It covers a repo or one of its issues, and all jobs or those of one name. A job's name can't be `*`. */
export const pauseKey = (issue?: number, name = "*") => `${issue ?? "repo"}/${name}`;

export const isPaused = (queue: QueueState, job: string) => {
  const { issue, name } = queue.jobs[job];
  return [pauseKey(), pauseKey(undefined, name), pauseKey(issue), pauseKey(issue, name)].some((key) => queue.pauses[key]);
};

/**
 * Gives free places to the jobs that wait for them, in the order that they asked. Every change to a lock, a pause or
 * the jobs calls it in the same write. A paused job keeps its places, but doesn't get new ones or hold up others.
 */
export const grant = (queue: Draft<QueueState>) => {
  for (const [name, entries] of Object.entries(queue.locks)) {
    const open = entries.filter(({ job }) => job in queue.jobs);
    const limits = open.filter(({ granted }) => granted).map(({ limit }) => limit);
    for (const entry of open) {
      if (entry.granted || isPaused(queue, entry.job)) continue;
      if (limits.length >= Math.min(...limits, entry.limit)) break;
      entry.granted = true;
      limits.push(entry.limit);
    }
    if (open.length) queue.locks[name] = open;
    else delete queue.locks[name];
  }
};

export const queueOf = (step: StepRunner, repo: string) => step.store(RepoQueue, { id: repo.toLowerCase() });
