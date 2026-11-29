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

/** What `factory container ssh` and `factory container resume` ask the deployer for. */
export type ShellRequest = Omit<Instance, "running"> & {
  /** Runs this instead of an interactive shell. */
  command?: string[];
  /** Restores this session's transcript, and holds the worktree, for `resume`. */
  session?: { conversation: string; agent: string };
  /** The lease that an earlier answer gave, which this request renews. */
  lease?: string;
};

/** What the router adds to a `ShellRequest`: what a run in the instance would get. */
export type ShellGrant = {
  /** The container's runtimes, whose accounts' credentials the instance gets. */
  runtimes: string[];
  /** The container's startup files. */
  files: Record<string, string | Record<string, unknown>>;
  /** A read-only token for cloning the repo. */
  cloneToken: string;
  /** A token for each of the container's code host policies. */
  tokens: { policy: string; repo: string; token: string }[];
  /** For `resume`: the session's agent as the outpost config has it, and the runtime's own session ID. */
  session?: { agent: { id: string; runtime: string } & Record<string, unknown>; runtimeSession: string };
};

/** How the CLI connects to an instance. */
export type ShellAccess = {
  /** What the CLI runs on the user's machine, attached to the terminal. */
  argv: string[];
  env?: Record<string, string>;
  /** Names the lease, which the CLI renews by asking again with it, and ends with `release`. */
  lease: string;
  /** When the instance may sleep again, unless the CLI asks again. In ms since the epoch. */
  leaseUntil: number;
  /** What the instance couldn't restore, such as a worktree snapshot. */
  notes?: string[];
};

/** Ends a lease before it lapses, when the CLI disconnects. */
export type ReleaseRequest = Omit<Instance, "running"> & { lease: string };
