import type { AccessPermission, OperatorsEntry, RepoPattern, RoleEntry } from "../contracts/router.ts";
import { allowsRepo } from "../lib/repos.ts";
import type { Operator, RemoteChannel } from "./channel.ts";

/**
 * The repos where a person has a permission. `any` is whether some role
 * grants it to them at all, on any repo.
 */
export type Grant = { any: boolean; covers(repo: string): boolean };

const NO_GRANT: Grant = { any: false, covers: () => false };

/** The roles that grant `permission`, and the repos each covers. */
const rolesWith = (operators: OperatorsEntry | undefined, permission: AccessPermission) =>
  Object.values(operators?.roles ?? {}).filter(
    (role): role is RoleEntry => Array.isArray(role?.can) && role.can.includes(permission),
  );

const inScope = (role: RoleEntry, repo: string) => !role.repos || allowsRepo(role.repos, repo);

/**
 * Whether any role grants `permission` on `repo`, to anyone. It reads only
 * the config, so it makes no call to the platform.
 */
export const granted = (operators: OperatorsEntry | undefined, permission: AccessPermission, repo: string) =>
  rolesWith(operators, permission).some((role) => inScope(role, repo));

/**
 * Where `person` has `permission`. `repos` are the repos that a
 * repo-dependent match, such as write access, is checked on. A match that
 * doesn't depend on the repo covers every repo in the role's `repos`, or
 * every repo without them. The channel is asked once for each role that
 * grants the permission.
 */
export const grantOf = async (
  operators: OperatorsEntry | undefined,
  channel: RemoteChannel,
  person: Operator,
  permission: AccessPermission,
  repos: string[],
): Promise<Grant> => {
  const roles = rolesWith(operators, permission);
  if (!roles.length) return NO_GRANT;
  let all = false;
  const patterns: RepoPattern[] = [];
  const found = new Set<string>();
  for (const role of roles) {
    const match = await channel.matchRole(role.who, person, [...new Set(repos.filter((repo) => inScope(role, repo)))]);
    if (match.all && !role.repos) all = true;
    else if (match.all) patterns.push(...role.repos!);
    for (const repo of match.repos) if (inScope(role, repo)) found.add(repo.toLowerCase());
  }
  return {
    any: all || patterns.length > 0 || found.size > 0,
    covers: (repo) => all || allowsRepo(patterns, repo) || found.has(repo.toLowerCase()),
  };
};
