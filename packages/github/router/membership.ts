import { type AppAuth, isTeamMember, roles } from "./repos.ts";

/** How long the router keeps GitHub's answer about a person's role on a repo, or their membership of a team. */
export const MEMBERSHIP_TTL_MS = 60_000;

/** Past this many entries, the cache drops the ones that have expired. */
const PRUNE_AT = 1000;

const cache = new Map<string, { expires: number; value: Promise<unknown> }>();

/** `load`'s answer for `key`, kept for `MEMBERSHIP_TTL_MS`. An answer that fails isn't kept. */
const cached = <T>(key: string, load: () => Promise<T>, now = Date.now()): Promise<T> => {
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.value as Promise<T>;
  if (cache.size >= PRUNE_AT) for (const [k, entry] of cache) if (entry.expires <= now) cache.delete(k);
  const value = load();
  cache.set(key, { expires: now + MEMBERSHIP_TTL_MS, value });
  value.catch(() => {
    if (cache.get(key)?.value === value) cache.delete(key);
  });
  return value;
};

/** Empties the cache. For tests. */
export const forgetMemberships = () => cache.clear();

/** `login`'s role on `repo`, as `roles` names it. `token` is minted only if the cache has no answer. */
export const repoRole = (token: () => Promise<string>, repo: string, login: string, now?: number) =>
  cached(
    `role:${repo.toLowerCase()}:${login.toLowerCase()}`,
    async () => (await roles(await token(), repo, [login])).get(login) ?? "none",
    now,
  );

/** Whether `login` is an active member of `team`, as `org/team-slug`. */
export const teamMember = (auth: () => Promise<AppAuth>, team: string, login: string, now?: number) =>
  cached(`team:${team.toLowerCase()}:${login.toLowerCase()}`, async () => isTeamMember(await auth(), team, login), now);
