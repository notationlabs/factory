import { timingSafeEqual } from "@notation/factory/router";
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
