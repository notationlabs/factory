import type { Build, BuildEvidence } from "./builds.ts";

export type Target = {
  accountId: string;
  namespace: string;
  prefix: string;
  deployer: string;
  routerWorker: string;
  compatibilityDate: string;
};

export type Outpost = { worker: string; container: string };
export type Source = Outpost & { hash: string; files: Record<string, string>; executables: string[] };
export type Pins = { repoId?: string; tag?: string; trigger?: string; appId?: string; namespaceId?: string };
export type Repair = Outpost & { repo: string; repoId: string } & (
  | { kind: "repo" }
  | { kind: "worker"; tag: string }
  | { kind: "trigger" | "not-started" | "retry-not-started"; tag: string; trigger: string; commit: string }
  | { kind: "started" | "retry-started"; tag: string; trigger: string; commit: string; build: string }
  | { kind: "application"; tag: string; trigger: string; appId: string; namespaceId: string }
);

export type Deployment = { repo: string; target: Target; tracked?: Outpost[] } & (
  | { action: "adopt"; inventory: (Outpost & { hash: string })[] }
  | { action: "deploy"; sources: Source[]; ref: string }
  | { action: "repair"; repair: Repair }
  | { action: "destroy" }
);

export type WatchedBuild = Outpost & {
  repo: string;
  ref: string;
  tag: string;
  commit: string;
  hash: string;
  repoId?: string;
  trigger?: string;
  /** A build started by branch can have no commit in its metadata. */
  build?: string;
};

export type Start = { since: number; before: string[] };
export type Intent = WatchedBuild & {
  previous: string | null;
  manual: boolean;
  nonce: string;
  timestamp: number;
  starting?: Start;
};

export type Receipt = {
  hash: string;
  pins?: Pins;
  creating?: "repo" | "worker" | "trigger";
  imported?: string;
  commit?: string;
  pending?: Intent;
  queued?: WatchedBuild;
  deleting?: boolean;
};

export type JournalOperation =
  | { op: "pin"; worker: string; pins: Pins; creating?: Receipt["creating"]; imported?: string }
  | { op: "cancel"; worker: string; commit: string; head: string | null }
  | { op: "cancelRetry"; worker: string; commit: string; tag: string; trigger: string; repoId: string; builds: string[] }
  | { op: "confirmRetry"; worker: string; commit: string; tag: string; trigger: string; repoId: string; build: Build }
  | { op: "read" | "forget"; worker: string }
  | { op: "checkIdle" | "deleting"; worker: string; builds: BuildEvidence[] }
  | { op: "reserve"; intent: Intent }
  | { op: "accept"; build: WatchedBuild }
  | { op: "reported"; worker: string; commit: string };

export type Journal = (operation: JournalOperation) => Promise<Receipt>;

/** The deployment Container's outbound proxy routes this host only to BuildWatch. */
export const journal: Journal = async (operation) => {
  const response = await fetch("http://builds.factory/", { method: "POST", body: JSON.stringify(operation) });
  if (!response.ok) throw new Error(`BuildWatch refused ${operation.op} with status ${response.status}.`);
  return (await response.json()) as Receipt;
};

export const sha256 = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

export const outpostWorkerName = async (target: Target, repo: string, container: string) =>
  `${target.prefix}-${(await sha256(`${repo.toLowerCase()}/${container}`)).slice(0, 12)}`;

export const sourceHash = (files: Record<string, string>, executables: string[]) =>
  sha256(JSON.stringify([Object.entries(files).sort(([a], [b]) => a.localeCompare(b)), executables]));

export const workersKey = (repo: string) => `outpost-workers/${repo.toLowerCase()}`;
export const sourceKey = (worker: string) => `outpost-source/${worker}`;
