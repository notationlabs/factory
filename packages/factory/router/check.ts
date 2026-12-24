import type { OutpostConfig } from "../contracts/outpost.ts";
import type { RemoteChannel, TokenProblem } from "./channel.ts";

/** The hub's side of the check: its connections' keys, such as `github/gh`, and its code host. */
export type CheckHub = {
  connections: string[];
  codeHost: { provider: string; channel: Pick<RemoteChannel, "checkToken"> };
};

/** What the check found. A deploy with a `problem` fails, and one with `warnings` goes on. */
export type OutpostCheck = { problem?: TokenProblem; warnings: string[] };

/**
 * Checks a repo's evaluated outpost config against the hub:
 * 1. Warns about each trigger that no event can reach, since the hub doesn't
 *    have its connection, or its channel is scoped to another repo.
 * 2. Has the code host check that it can mint a token for each policy that a
 *    container lists. The first one that it can't is the problem.
 * Throws if the code host doesn't answer.
 */
export const checkOutpost = async (repo: string, outpost: OutpostConfig, hub: CheckHub): Promise<OutpostCheck> => {
  const warnings: string[] = [];
  for (const [id, trigger] of Object.entries(outpost.triggers ?? {})) {
    const target = outpost.channels?.[trigger.channel];
    if (!target) continue;
    if (!hub.connections.includes(`${target.provider}/${target.connection}`)) {
      warnings.push(`The trigger ${id} can never run, since the hub has no ${target.provider} connection named ${target.connection}.`);
    } else if (target.provider === hub.codeHost.provider && target.scope !== repo) {
      warnings.push(`The trigger ${id} can never run, since its channel ${trigger.channel} is for ${target.scope}, and ${repo}'s outpost only gets ${repo}'s events.`);
    }
  }
  const listed = new Set(Object.values(outpost.containers ?? {}).flatMap((container) => container.policies));
  for (const id of listed) {
    const policy = outpost.policies?.[id];
    if (policy?.provider !== hub.codeHost.provider) continue;
    const target = typeof policy.repo === "string" ? policy.repo : repo;
    const problem = await hub.codeHost.channel.checkToken(target, policy.permissions as Record<string, "read" | "write">);
    if (problem) return { problem: { ...problem, error: `The policy ${id} can't get a token. ${problem.error}` }, warnings };
  }
  return { warnings };
};
