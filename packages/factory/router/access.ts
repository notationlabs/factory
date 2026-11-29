import type { AccessPermission, OperatorsEntry, RoleEntry } from "../contracts/router.ts";
import { allowsRepo } from "../lib/repos.ts";
import type { Operator, RemoteChannel } from "./channel.ts";

/** The roles that grant `permission`. */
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
 * The repos among `repos` where `person` has `permission`. The channel is
 * asked once for each role that grants the permission, about the repos in
 * the role's `repos` that no earlier role allowed. Throws if the platform
 * can't answer.
 */
export const allowedRepos = async (
  operators: OperatorsEntry | undefined,
  channel: RemoteChannel,
  person: Operator,
  permission: AccessPermission,
  repos: string[],
): Promise<string[]> => {
  const allowed = new Set<string>();
  for (const role of rolesWith(operators, permission)) {
    const asked = [...new Set(repos.filter((repo) => inScope(role, repo) && !allowed.has(repo.toLowerCase())))];
    if (!asked.length) continue;
    const match = await channel.matchRole(role.who, person, asked);
    for (const repo of match.all ? asked : match.repos) if (inScope(role, repo)) allowed.add(repo.toLowerCase());
  }
  return repos.filter((repo) => allowed.has(repo.toLowerCase()));
};
