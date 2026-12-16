import type { BuildEvidence } from "./builds.ts";

export class DeploymentRejected extends Error {
  static readonly code = "DeploymentRejected";
  override name = DeploymentRejected.code;
}

export type Target = {
  accountId: string;
  namespace: string;
  prefix: string;
  deployer: string;
  routerWorker: string;
  compatibilityDate: string;
};

export type Outpost = { worker: string; container: string };
export type Source = Outpost & { publishKey: string; router: string; hash: string; files: Record<string, string>; executables: string[] };
export type Pins = { appId?: string; namespaceId?: string };
export type Claim = { worker: string; owner: string; commit: string; uuid: string };

export type Deployment = { repo: string; target: Target; tracked?: Outpost[] } & (
  | { action: "adopt"; inventory: (Outpost & { hash: string })[] }
  | { action: "deploy"; sources: Source[]; ref: string }
  | { action: "retry"; build: WatchedBuild }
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
  owner?: string;
  retried?: boolean;
};

export type Intent = WatchedBuild & {
  previous: string | null;
  nonce: string;
  timestamp: number;
};

type Published = { kind: "pushed"; hash: string; commit: string; ref: string; version?: string };

export type Receipt = {
  source?: Published | { kind: "imported"; hash: string };
  pins?: Pins;
} & (
  | { state: "ready" }
  | { state: "staging"; intent: Intent }
  | { state: "deleting" }
);

export const publication = (receipt?: Receipt) => receipt?.source?.kind === "pushed" ? receipt.source : undefined;

export const canRetry = (receipt: Receipt | undefined, build: WatchedBuild) => {
  const source = publication(receipt);
  if (!receipt || source?.commit !== build.commit || source.hash !== build.hash) return false;
  if (receipt.state === "staging") return receipt.intent.retried && receipt.intent.previous === build.commit;
  return receipt.state === "ready";
};

export type JournalOperation =
  | { op: "pin"; worker: string; pins: Pins; imported?: string }
  | { op: "cancel"; worker: string; commit: string; head: string | null }
  | { op: "read" | "forget"; worker: string }
  | { op: "checkIdle" | "deleting"; worker: string; builds: BuildEvidence[] }
  | { op: "reserve"; intent: Intent }
  | { op: "accept"; build: WatchedBuild }
  | { op: "rejected"; worker: string; commit: string };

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
