import type { ResourceGroup } from "@notation/resource";
import type { ChannelEntry } from "./channel.ts";

/**
 * A kind of agent, which a container's image installs the CLI of. `setup`
 * is a root shell script that installs the CLI system-wide, which the
 * deployer adds to the container's image. `runner` is the source of its
 * runner module, a `RuntimeRunner`, which the runner imports to run the
 * runtime's agents.
 */
export type Runtime = { id: string; setup?: string; runner?: string };

/** An agent persona for a runtime. Its provider decides its settings. */
export interface Agent extends ResourceGroup {
  readonly runtime: Runtime;
}

/** Credentials a container may ask the router for. `provider` names what mints them (e.g. "github": the code host). */
export interface PolicyContract extends ResourceGroup {
  readonly provider: string;
}

/** A kind of machine, with the runtimes that its image has. */
export interface ContainerContract extends ResourceGroup {
  readonly runtimes: Runtime[];
}

/** A machine size given as its resources, in place of one of the provider's names. */
export type CustomInstanceType = { vcpu: number; memoryMib: number; diskMb: number };

/** In an outpost's config: a container, with its runtimes' and policies' ids. */
export type ContainerEntry = {
  /** The Dockerfile, relative to `.factory/`. Without it, the container gets Factory's default image. */
  image?: string;
  /** The size of the machine: one of the provider's names, or its resources. */
  instanceType?: string | CustomInstanceType;
  /** The longest that an agent may take in one run. An outpost deployed before this existed has none, and gets the runner's default. */
  runTimeoutMs?: number;
  /** The longest that an agent, or a command of a job, may go without any output. An outpost deployed before this existed has none, and then there is no such limit. */
  idleTimeoutMs?: number;
  runtimes: string[];
  policies: string[];
  files: Record<string, string | Record<string, unknown>>;
};

/** In an outpost's config: a policy. The rest is its provider's. */
export type PolicyEntry = { provider: string } & Record<string, unknown>;

/**
 * In an outpost's config: an agent. The runner adds `commitTrailer` to each
 * commit that the agent makes. The rest is its runtime's settings.
 */
export type AgentEntry = { runtime: string; commitTrailer?: string } & Record<string, unknown>;

/**
 * In an outpost's config: the whole dispatch rule. A delivery of `event` on
 * `channel` that `match` accepts runs `agent` in `container`. With `worktree`,
 * the run's branch is named from the event, cut from `base`: the function
 * isn't data, so the deployer runs the config to call it.
 */
export type TriggerEntry = {
  channel: string;
  event: string;
  match: unknown;
  agent: string;
  container: string;
  worktree?: { base?: string };
};

/** In an outpost's config: the events on a channel that a selector matches. */
export type EventEntry = Pick<TriggerEntry, "channel" | "event" | "match">;

/**
 * In an outpost's config: a job. Its workflow isn't data, so the hub runs the config in an isolate to call it.
 * `secrets` are the outpost secrets that its steps can ask for.
 */
export type JobEntry = Pick<TriggerEntry, "channel" | "event" | "container"> & {
  match: { labels: string[]; from: unknown; actions: string[] };
  secrets: string[];
  /** How long the job may work, in milliseconds. Without it, the hub uses its default. Only a job with a durable workflow can have it. */
  timeoutMs?: number;
  /** The repos, as `owner/name`, that the job's workflow can create issues in. The hub must allow them too. */
  issueRepos?: string[];
  /** The events that pause and resume the job. */
  pause?: EventEntry;
  resume?: EventEntry;
  /** The events that stop the job. Only a job with a durable workflow can have them. */
  stop?: EventEntry;
  /** Whether the job's workflow runs on Durable. */
  durable?: true;
  /** Only set for a job that is declared with nodes. A hub from version 0.14 reads them while it's being upgraded. */
  nodes?: { id: string; agent: string; needs: string[]; secrets: string[]; check?: string }[];
  requiredChecks?: string[];
};

/** An outpost's config, keyed by each resource's id. */
export type OutpostConfig = {
  channels: Record<string, ChannelEntry>;
  containers: Record<string, ContainerEntry>;
  policies: Record<string, PolicyEntry>;
  agents: Record<string, AgentEntry>;
  triggers: Record<string, TriggerEntry>;
  jobs?: Record<string, JobEntry>;
};
