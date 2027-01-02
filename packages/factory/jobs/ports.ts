import type { JobAction, JobResponse } from "../router/index.ts";
import type { Outcome } from "./instance.ts";

export type JobFile = Extract<JobAction, { kind: "publish" }>["files"][number];

/** Something that the hub won't do, whatever the number of tries. Its message tells the person what to change. */
export class Refusal extends Error {}

/** What a runner needs for an agent or a command. The hub adds the clone token and the secrets when it sends it. */
export type RunRequest = {
  id: string;
  repo: string;
  issue: { number: number; title: string; body: string | null };
  name: string;
  base: { branch: string; sha: string };
  candidate?: { head: string; pull: number; base: string };
  secrets: string[];
  /** The ID of the container that the step named. Without it, the run uses the job's container. */
  container?: string;
  command?: string;
  /** Environment variables for the command. */
  env?: Record<string, string>;
  agent?: string;
  runtime?: string;
  edit?: boolean;
  verdicts?: string[];
  context?: Record<string, unknown>;
  /** What the agent writes apart from its summary. */
  notes?: string;
  /** The run whose checkout and session it continues, after the account ran out or the agent was stopped at a time limit. */
  resume?: { run: string; origin: string; sessionId?: string };
  /** What the hub saved about the job when it started. The jobs pass it on as it is. */
  settings?: unknown;
};

/** The hub's access to the world. Only the hub's own workflows call it, so a repo's workflow never sees a credential. */
export type Ports = {
  /**
   * Does a job's action on the code host. It must be safe to repeat, as the one of the GitHub channel is. With the job's
   * `settings`, it throws a `Refusal` if the hub no longer serves the repo or the outpost no longer has the job.
   */
  act(repo: string, action: JobAction, settings?: unknown): Promise<JobResponse>;
  /**
   * Starts a runner in a new container, if the hub and the outpost's current config still allow it. A second runner with
   * the same ID can't claim the run. If this throws, the job tries again for 45 minutes, in which an image can finish
   * building. A `Refusal` fails the step at once.
   */
  dispatch(run: RunRequest): Promise<void>;
  /** The files of a change. They can be larger than a row of the engine's database, so they don't go through steps. */
  files: {
    save(run: string, files: JobFile[]): Promise<void>;
    load(run: string): Promise<JobFile[]>;
    /** Deletes the files of all runs of a job. Their IDs start with the job's ID and `_`. */
    remove(job: string): Promise<void>;
  };
  /**
   * The name of the repo `to`, if the repo's outpost and the hub both let the job create issues in it now. Otherwise it
   * throws a `Refusal`.
   */
  issueRepo(repo: string, settings: unknown, to: string): Promise<string>;
  /** The instances of Durable that run the repos' workflows. Each call must be safe to repeat. */
  jobs: {
    start(repo: string, job: string, params: { repo: string; issue: RunRequest["issue"] }): Promise<void>;
    /** Gives a job's workflow the outcome of a step that it asked for. */
    answer(repo: string, job: string, request: string, outcome: Outcome): Promise<void>;
    /** Deletes the instance of a job that has ended, with everything that it saved. */
    remove(repo: string, job: string): Promise<void>;
  };
  /** When each runtime's account can be used again. All repos of the hub share it. */
  usage: { until(runtime: string): Promise<number>; limit(runtime: string, until: number): Promise<void> };
  now(): number;
};
