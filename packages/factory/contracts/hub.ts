import type { ResourceGroup } from "@notation/resource";
import type { Connection } from "./connection.ts";
import type { Runtime } from "./outpost.ts";
import type { RepoPattern, Router } from "./router.ts";
import type { Vault, VaultSecret } from "./vault.ts";

/** Where the repos live, which of them get outposts (`allow`), and what mints containers' code credentials. An infra has one. */
export interface CodeHost extends ResourceGroup {
  readonly connection: Connection;
  readonly allow: RepoPattern[];
  /** The source of its runner module, a `CodeHostRunner`, which the runner imports to clone and push. */
  readonly runner?: string;
}

/** Who may sign in to the running hub, and what each person may do there. Declared, not managed: it contributes to the router's config. */
export interface OperatorAuth extends ResourceGroup {
  readonly provider: string;
}

/**
 * Credentials an agent runtime runs on. The deployer binds each of `secrets`
 * and injects it into containers that list `runtime`.
 */
export interface Account extends ResourceGroup {
  readonly runtime: Runtime;
  /** Keyed by the env var name that containers read the secret as, such as `CLAUDE_CODE_OAUTH_TOKEN`. */
  readonly secrets: Record<string, VaultSecret>;
}

/**
 * Something the hub runs for its containers. Every container on the hub
 * reaches a service at `http://<name>.factory`, with no credential. The
 * service gets each request with `SERVICE_HEADERS`, which the hub sets and
 * the container can't. A service can also ask for `ServiceEvent`s. The
 * provider decides how the service runs.
 */
export interface Service extends ResourceGroup {
  /** Containers reach the service at `<name>.factory`. */
  readonly name: string;
}

/**
 * The headers that name the sender of a request to a service. `conversation`
 * is the id of the conversation whose run sent it, such as
 * `github:acme/api#42`. A request that no run sent, such as one from
 * `factory container ssh`, doesn't have it. The hub drops any `x-factory-*`
 * header that the container sent.
 */
export const SERVICE_HEADERS = {
  repo: "x-factory-repo",
  container: "x-factory-container",
  conversation: "x-factory-conversation",
} as const;

/** Whether `name` can be a service's name: a DNS label that isn't `state` or `runner`, which the outpost already serves. */
export const isServiceName = (name: string) =>
  /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name) && name !== "state" && name !== "runner";

/** Checks and builds outposts' containers, and gives them `accounts`' credentials. */
export interface Deployer extends ResourceGroup {
  readonly router: Router;
  readonly vault: Vault;
  readonly accounts: Account[];
}

/** A container instance that has taken a run, as `factory container ssh` names it. */
export type Instance = {
  repo: string;
  container: string;
  /** `worktree:<branch>` or `scratch:<conversation>`. */
  name: string;
  running: boolean;
};

/**
 * What `factory container ssh` and `factory container resume` ask the
 * deployer for. The router adds what a run in the instance would get: the
 * container's runtimes, its startup files, and new tokens.
 */
export type ShellRequest = Omit<Instance, "running"> & {
  /** Runs this instead of an interactive shell. */
  command?: string[];
  /**
   * For `resume`: restores this session's transcript, and holds the worktree.
   * `agent` is the session's agent as the outpost config has it, and
   * `runtimeSession` the runtime's own session ID.
   */
  session?: { conversation: string; agent: { id: string; runtime: string } & Record<string, unknown>; runtimeSession: string };
  /** The lease that an earlier answer gave, which this request renews. */
  lease?: string;
  /** The container's runtimes, whose accounts' credentials the instance gets. */
  runtimes: string[];
  /** The container's startup files. */
  files: Record<string, string | Record<string, unknown>>;
  /** A read-only token for cloning the repo. */
  cloneToken: string;
  /** A token for each of the container's code host policies. */
  tokens: { policy: string; repo: string; token: string }[];
  /** A token for each of the container's policies whose provider is one of the hub's token providers. */
  providerTokens?: { policy: string; token: string }[];
};

/** How the CLI connects to an instance. */
export type ShellAccess = {
  /** What the CLI runs on the user's machine, attached to the terminal. */
  argv: string[];
  env?: Record<string, string>;
  /** Names the lease, which the CLI renews by asking again with it, and ends with `release`. */
  lease: string;
  /**
   * How long the lease keeps the instance awake, in ms from when the CLI gets
   * the answer, unless the CLI asks again. It is a duration, so the CLI's
   * clock doesn't have to agree with the provider's.
   */
  leaseMs: number;
  /** What the instance couldn't restore, such as a worktree snapshot. */
  notes?: string[];
};

/**
 * Why the instance refused a connection, which the router answers with
 * `refused` as the status: 409 when a run or another session uses the
 * worktree, and 422 when the session's runtime has no interactive interface.
 */
export type ShellRefusal = { refused: 409 | 422; error: string };

/** Ends a lease before it lapses, when the CLI disconnects. */
export type ReleaseRequest = Omit<Instance, "running"> & { lease: string };
