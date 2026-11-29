import type { RouterStore } from "./handle.ts";

/** What names a session: an agent's runs in one conversation of a repo. */
export type SessionKey = { repo: string; conversation: string; agent: string };

/**
 * What a session ID resolves to. `container` and `instance` are where the
 * conversation's last run was dispatched, with `instance` as
 * `worktree:<branch>` or `scratch:<conversation>`. `runtimeSession` is the
 * runtime's own session ID, once a run's runner reports it.
 */
export type SessionRecord = SessionKey & {
  id: string;
  container: string;
  instance: string;
  runtimeSession?: string;
};

/** Where the router keeps session records, by their ID. */
export type SessionStore = {
  get(id: string): Promise<SessionRecord | undefined>;
  put(record: SessionRecord): Promise<void>;
  /** The repo's sessions. Without it, the router can't list the sessions that a person may resume. */
  list?(repo: string): Promise<SessionRecord[]>;
};

/** The router's page for a session, which `factory container resume` takes in place of the ID. */
export const SESSION_PATH = "/s/";

export const sessionUrl = (origin: string, id: string) => `${origin}${SESSION_PATH}${id}`;

/** The instance name of a run's worktree, as `factory container ssh` takes it. */
export const instanceName = (conversation: string, worktree?: { branch: string }) =>
  worktree ? `worktree:${worktree.branch}` : `scratch:${conversation}`;

/** The worktree of an instance name: a branch's, or a conversation's scratch worktree. Undefined if it isn't an instance name. */
export const parseInstanceName = (name: string): { branch: string } | { conversation: string } | undefined => {
  if (name.startsWith("worktree:") && name.length > "worktree:".length) return { branch: name.slice("worktree:".length) };
  if (name.startsWith("scratch:") && name.length > "scratch:".length) return { conversation: name.slice("scratch:".length) };
  return undefined;
};

// Lowercase letters and digits, without i, l, o and u, which read as other characters.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const LENGTH = 6;
const ATTEMPTS = 8;

/**
 * The session ID that `key` takes on attempt `attempt`: 30 bits of a hash of
 * the key and the attempt. Two dispatches of the same key get the same ID
 * without a lock, and a later attempt is only needed when another key holds
 * the ID.
 */
const candidate = async (key: SessionKey, attempt: number) => {
  const text = JSON.stringify([key.repo.toLowerCase(), key.conversation, key.agent, attempt]);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let bits = 0;
  for (let i = 0; i < 4; i++) bits = (bits << 8) | hash[i]!;
  let id = "";
  for (let i = 0; i < LENGTH; i++) id += ALPHABET[(bits >>> (i * 5)) & 31];
  return id;
};

const sameKey = (record: SessionRecord, key: SessionKey) =>
  record.repo.toLowerCase() === key.repo.toLowerCase() && record.conversation === key.conversation && record.agent === key.agent;

/**
 * Gives the session of `key` its ID on its first dispatch, and records where
 * the dispatch runs. A later dispatch keeps the ID. If the dispatch runs in
 * another instance, the record forgets the runtime's session, since the
 * runner there starts a new one.
 */
export const assignSession = async (
  store: SessionStore,
  key: SessionKey,
  place: { container: string; instance: string },
): Promise<SessionRecord> => {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const id = await candidate(key, attempt);
    const existing = await store.get(id);
    if (existing && !sameKey(existing, key)) continue;
    if (existing && existing.container === place.container && existing.instance === place.instance) return existing;
    const moved = existing && existing.instance !== place.instance;
    const { runtimeSession, ...rest }: SessionRecord = existing ?? { id, ...key, ...place };
    const record: SessionRecord = { ...rest, ...place, ...(runtimeSession && !moved && { runtimeSession }) };
    await store.put(record);
    return record;
  }
  throw new Error(`The hub couldn't find a free session ID for ${key.repo}.`);
};

/** Notes the runtime's session ID that a run's runner reported for the session `id`. Resolves to the record, if the store has it. */
export const noteRuntimeSession = async (store: SessionStore, id: string, runtimeSession: string | undefined) => {
  const record = await store.get(id);
  if (!record || !runtimeSession || record.runtimeSession === runtimeSession) return record;
  const updated = { ...record, runtimeSession };
  await store.put(updated);
  return updated;
};

/** What the session ID `id` resolves to, if the hub has it. */
export const resolveSession = async (store: RouterStore, id: string) => store.sessions?.get(id);
