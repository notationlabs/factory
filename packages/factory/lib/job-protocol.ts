import type { JobIssue } from "../contracts/job.ts";

// What the hub's job queue and the isolate that runs a workflow send each other. A running job keeps the program that it
// started with, so a later version of the hub must still understand these messages. Only add to them.

/** `container` is the ID of the container that the step runs in. Without it, the step runs in the job's container. */
type RunArgs = { name: string; at: number; secrets?: string[]; container?: string };
type AgentArgs = RunArgs & { agent: string; context?: Record<string, unknown>; notes?: string };

/** The arguments of each kind of step. A number refers to the step that made a value. */
export type StepArgs = {
  base: {};
  edit: AgentArgs & { base?: number };
  review: AgentArgs & { verdicts: string[] };
  exec: RunArgs & { command: string; env?: Record<string, string> };
  publish: { change: number; title?: string; body?: string };
  checks: { pull: number; names: string[] };
  merge: { pull: number; approvals: number[] };
  comment: { text: string; on?: number };
  issue: { repo: string; title: string; body: string; /** The pull request that the issue links to. */ on?: number };
  lock: { name: string; limit: number };
  unlock: { lock: number };
};

export type StepKind = keyof StepArgs;

/** A step that a workflow asked for. */
export type StepRequest = { [K in StepKind]: { kind: K; args: StepArgs[K] } }[StepKind];

/** A step that ended, in the order that the steps ended. */
export type StepResult = { step: number; at: number; value?: unknown; error?: string };

export type JobReplay = {
  /** The job's name in the outpost's config. */
  job: string;
  repo: string;
  issue: JobIssue;
  /** When the job started, in ms since the epoch. */
  started: number;
  results: StepResult[];
};

export type JobProgress = {
  /** Every step that the workflow asked for, from its start. */
  steps: StepRequest[];
  /** Set when the workflow returned or threw. */
  end?: { text?: string; error?: string };
};
