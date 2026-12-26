import type { OutpostsEnv } from "./outposts.ts";
import type { SecretsStoreSecret } from "./types.ts";
import { allowsRepo, timingSafeEqual } from "@notation/factory/router";
import { sha256 } from "../lib/sha256.ts";

export type CredentialRequest = {
  name: string;
  version: string;
  lease: string;
  action: "acquire" | "renew" | "release";
  value?: string;
};

export type CredentialResult = { status: number; value?: string };

type Stored = {
  version: string;
  value?: string;
  owner?: string;
  expires?: number;
  released?: string;
};

type Storage = {
  get(key: string): Promise<Stored | undefined>;
  put(key: string, record: Stored): Promise<void>;
};

/** The caller serializes requests for each account secret, including checks against the current vault value. */
export async function updateCredential(
  storage: Storage,
  seed: string,
  request: CredentialRequest,
  now = Date.now(),
): Promise<CredentialResult> {
  const { version, lease, action, value } = request;
  if (!seed || typeof version !== "string" || !timingSafeEqual(version, await sha256(seed))) return { status: 403 };
  if (typeof lease !== "string" || !lease || !["acquire", "renew", "release"].includes(action)) return { status: 400 };
  const saved = await storage.get("credential");
  // A replacement in the vault invalidates the old login and its outstanding lease.
  const current = saved?.version === version ? saved : { version };
  const active = (current.expires ?? 0) > now;
  if (action === "acquire") {
    if (active && current.owner !== lease) return { status: 409 };
  } else {
    // A release can reach the hub even if the runner never sees the response.
    if (action === "release" && current.released === lease) return { status: 204 };
    // Expiry permits a takeover. Until then the last owner can still save a refresh.
    if (current.owner !== lease) return { status: 410 };
    if (value !== undefined) {
      if (typeof value !== "string" || !value || value.length > 65536) return { status: 400 };
      current.value = value;
    }
  }
  if (action === "release") {
    current.released = lease;
    delete current.owner;
    delete current.expires;
  } else {
    delete current.released;
    current.owner = lease;
    current.expires = now + 90_000;
  }
  await storage.put("credential", current);
  return action === "acquire" ? { status: 200, value: current.value ?? seed } : { status: 204 };
}

/** A job must explicitly name every required outpost secret. An empty list grants only the runtime's credentials. */
export const containerCredentials = async (
  bindings: Pick<OutpostsEnv, "ACCOUNTS" | "OUTPOST_SECRETS"> & Record<string, unknown>,
  runtimes: string[],
  repo: string,
  requested?: string[],
) => {
  const env: Record<string, string> = {};
  for (const runtime of runtimes) {
    const account = bindings.ACCOUNTS[runtime];
    if (!account) throw new Error(`The hub has no account for the runtime ${runtime}.`);
    for (const name of account.secrets) env[name] = await (bindings[name] as SecretsStoreSecret).get();
  }
  const missing = new Set(requested);
  for (const secret of bindings.OUTPOST_SECRETS ?? []) {
    if (requested ? !missing.has(secret.name) : secret.jobsOnly) continue;
    if (!allowsRepo(secret.allowedRepos, repo)) continue;
    const value = await (bindings[secret.binding] as SecretsStoreSecret).get();
    if (value) missing.delete(secret.name);
    env[secret.name] = value;
  }
  if (missing.size) throw new Error(`Missing required job secrets: ${[...missing].join(", ")}`);
  return env;
};
