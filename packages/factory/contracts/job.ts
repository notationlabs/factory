import type { Agent, ContainerContract } from "./outpost.ts";

export type JobIssue = { number: number; title: string; body: string | null };

/**
 * A value that a step of a job made. `step` identifies the step. The hub looks the value up by it in its own records,
 * so a workflow can't change what a value refers to.
 */
type StepValue = { readonly step: number };

type Notes = {
  /**
   * What the agent wrote for the step's `notes`, up to 30,000 characters. It's empty if the agent had nothing to write,
   * and `undefined` if it gave no answer.
   */
  readonly notes?: string;
};

/** A commit of the default branch. */
export type BaseCommit = StepValue & { readonly branch: string; readonly sha: string };

/** Changes that an agent committed. The hub keeps the files' contents until the workflow publishes them. */
export type Change = StepValue & Notes & { readonly summary: string; /** The paths that differ from the base. */ readonly files: string[] };

/** A pull request at an exact commit. Publishing another change to it returns a new value. */
export type PullRequest = StepValue & {
  readonly number: number;
  /** The commit's SHA. */
  readonly head: string;
  /** The SHA of the default branch's commit that `head` includes. */
  readonly base: string;
};

/** An agent's verdict on an exact commit. */
export type Review<Verdict extends string = DefaultVerdict> = StepValue & Notes & {
  readonly commit: string;
  readonly verdict: Verdict;
  readonly summary: string;
};

export type DefaultVerdict = "approved" | "fix";

export type CommandResult = StepValue & {
  readonly commit: string;
  /**
   * The exit code, or `null` if the command was stopped. If it was stopped at the container's `runTimeout` or
   * `idleTimeout`, `stderr` ends with a line that says so.
   */
  readonly code: number | null;
  /** The last 64,000 characters of standard output. */
  readonly stdout: string;
  /** The last 16,000 characters of standard error. */
  readonly stderr: string;
};

/** The results of GitHub Actions checks on an exact commit, by their names. */
export type CheckResults = StepValue & {
  readonly commit: string;
  readonly passed: string[];
  readonly failed: string[];
  /** The checks that hadn't finished when the default branch moved. */
  readonly pending: string[];
};

/** An issue that `createIssue` created. */
export type CreatedIssue = { readonly number: number; readonly url: string };

type StepOptions = {
  /** The step's name in messages. An agent's step defaults to the agent's ID. */
  name?: string;
  /** Names of outpost secrets that this step gets. The job's `secrets` must list them. */
  secrets?: string[];
  /**
   * The container that the step runs in a new instance of. The default is the job's `container`. An agent needs one with
   * its runtime. The step doesn't get the container's policies.
   */
  container?: ContainerContract;
};

type AgentOptions = StepOptions & {
  /** JSON that the agent gets as its input, next to the issue. */
  context?: Record<string, unknown>;
  /** Asks the agent for a text apart from its summary, such as "What the docs don't say about the API". The result has it as `notes`. */
  notes?: string;
};

export type EditOptions = AgentOptions & {
  /** Where the agent starts. The default is the default branch as it is now. */
  at?: BaseCommit | PullRequest;
  /** A commit of the default branch to merge into the pull request. The agent resolves the conflicts. */
  base?: BaseCommit;
};

export type ReviewOptions<Verdict extends string> = AgentOptions & {
  /** The commit to evaluate. The default is the default branch as it is now. */
  at?: BaseCommit | PullRequest;
  /** The verdicts that the agent chooses from. The default is `approved` and `fix`. */
  verdicts?: readonly Verdict[];
};

export type ExecOptions = StepOptions & {
  /** The commit to check out. The default is the default branch as it is now. */
  at?: BaseCommit | PullRequest;
  /** Environment variables for the command. Use them to pass text from an issue, which isn't safe to put in a command. */
  env?: Record<string, string>;
};

/**
 * What a job's workflow can do. Each function is a step. The hub runs it, saves its result, and never repeats a step
 * that finished. A step that fails throws an error, and the job stops unless the workflow catches it.
 */
export type JobContext = {
  readonly repo: string;
  /** The issue as it was when the job was queued. */
  readonly issue: JobIssue;
  /** Resolves to the default branch's latest commit. */
  base(): Promise<BaseCommit>;
  /** Runs an agent that changes the code in its own checkout. It can't push. */
  edit(agent: Agent, options?: EditOptions): Promise<Change>;
  /** Runs an agent that evaluates a commit, and can't change it. */
  review<Verdict extends string = DefaultVerdict>(agent: Agent, options?: ReviewOptions<Verdict>): Promise<Review<Verdict>>;
  /** Runs a shell command in a clean checkout. */
  exec(command: string, options?: ExecOptions): Promise<CommandResult>;
  /** Opens a pull request with the change, or updates the pull request that the change started from. */
  publish(change: Change, options?: { title?: string; body?: string }): Promise<PullRequest>;
  /** Waits up to two hours for GitHub Actions checks. It stops waiting if the default branch moves. */
  checks(pull: PullRequest, names: string[]): Promise<CheckResults>;
  /**
   * Fast-forwards the default branch to the pull request's exact commit. Each of `approvals` must be a positive result
   * for that commit: an `approved` verdict, a command that exited with 0, or checks that all passed. Resolves to
   * `false`, without merging, if the default branch has moved.
   */
  merge(pull: PullRequest, approvals: (Review<string> | CommandResult | CheckResults)[]): Promise<boolean>;
  /** Comments on the issue, or on a pull request of the job. */
  comment(text: string, options?: { on?: PullRequest }): Promise<void>;
  /**
   * Creates an issue in another repo, as the hub's App. The job's `issueRepos` and the hub must both allow the repo.
   * `body` is markdown, which can come from an agent. The hub removes its mentions, HTML and references to issues, and
   * adds a link to the job's issue, and to `pull` if it's set.
   */
  createIssue(issue: { repo: string; title: string; body: string; pull?: PullRequest }): Promise<CreatedIssue>;
  /**
   * Runs `task` while the job has the lock `name`, which all jobs of the repo share. Jobs get it in the order that they
   * ask for it. `limit` is how many jobs can have it at the same time, and defaults to 1. If jobs ask for
   * different limits, the lowest applies.
   */
  lock<T>(name: string, task: () => Promise<T>): Promise<T>;
  lock<T>(name: string, options: { limit?: number }, task: () => Promise<T>): Promise<T>;
};

/**
 * The code of a job. The hub runs it again from the start after each step, with the results of the finished steps, so
 * it must make the same decisions each time. It can use any JavaScript, but can only wait for steps.
 *
 * The job finishes when the workflow returns, and stops when it throws. The hub posts the returned text or the error on
 * the issue.
 */
export type Workflow = (job: JobContext) => Promise<string | void>;
