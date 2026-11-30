import type { AccessPermission, OperatorsEntry, RoleEntry } from "../contracts/router.ts";
import { allowsRepo } from "../lib/repos.ts";
import type { Operator, RemoteChannel, RoleMatch } from "./channel.ts";

/** The roles that grant `permission`, or any of them for a list. */
const rolesWith = (operators: OperatorsEntry | undefined, permission: AccessPermission | AccessPermission[]) => {
  const wanted = [permission].flat();
  return Object.values(operators?.roles ?? {}).filter(
    (role): role is RoleEntry => Array.isArray(role?.can) && role.can.some((can) => wanted.includes(can)),
  );
};

const inScope = (role: RoleEntry, repo: string) => !role.repos || allowsRepo(role.repos, repo);

/**
 * Whether any role grants `permission` on `repo`, to anyone. It reads only
 * the config, so it makes no call to the platform.
 */
export const granted = (operators: OperatorsEntry | undefined, permission: AccessPermission, repo: string) =>
  rolesWith(operators, permission).some((role) => inScope(role, repo));

/**
 * The repos among `repos` where `person` has `permission`, or any of them
 * for a list. The channel is asked once for each role that grants the
 * permission, about the repos in the role's `repos` that no earlier role
 * allowed. A role whose check fails
 * is skipped, so another role can still allow the repos. Throws only if no
 * role allowed any repo and some role's check failed, since then the
 * platform couldn't say.
 */
export const allowedRepos = async (
  operators: OperatorsEntry | undefined,
  channel: RemoteChannel,
  person: Operator,
  permission: AccessPermission | AccessPermission[],
  repos: string[],
): Promise<string[]> => {
  const allowed = new Set<string>();
  let failure: unknown;
  for (const role of rolesWith(operators, permission)) {
    const asked = [...new Set(repos.filter((repo) => inScope(role, repo) && !allowed.has(repo.toLowerCase())))];
    if (!asked.length) continue;
    let match: RoleMatch;
    try {
      match = await channel.matchRole(role.who, person, asked);
    } catch (error) {
      failure ??= error;
      continue;
    }
    for (const repo of match.all ? asked : match.repos) if (inScope(role, repo)) allowed.add(repo.toLowerCase());
  }
  if (!allowed.size && failure !== undefined) throw failure;
  return repos.filter((repo) => allowed.has(repo.toLowerCase()));
};
