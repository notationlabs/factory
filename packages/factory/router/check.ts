import type { OutpostConfig } from "../contracts/outpost.ts";
import type { IssueRepo } from "../contracts/router.ts";
import { issueRepo } from "../lib/repos.ts";
import type { RemoteChannel, TokenProblem } from "./channel.ts";
import type { RemoteTokenProvider } from "./token-provider.ts";

/** The hub's side of the check: its connections' keys, such as `github/gh`, and its code host. */
export type CheckHub = {
  connections: string[];
  codeHost: { provider: string; connection?: string; issueRepos?: IssueRepo[]; channel: Pick<RemoteChannel, "checkToken"> };
  /** The hub's token provider by its name. Throws if the hub doesn't have it, or it doesn't allow the repo. */
  tokenProvider(name: string): Pick<RemoteTokenProvider, "checkToken">;
};

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** What the check found. A deploy with a `problem` fails, and one with `warnings` goes on. */
export type OutpostCheck = { problem?: TokenProblem; warnings: string[] };

/**
 * Checks a repo's evaluated outpost config against the hub:
 * 1. Warns about each trigger, and each `pause`, `resume` or `stop` of a job, that no event can reach, since the hub doesn't
 *    have its connection, or its channel is scoped to another repo.
 * 2. Has the code host or a token provider check that it can mint a token
 *    for each policy that a container lists. The first one that it can't is
 *    the problem.
 * 3. Warns about each of a job's `issueRepos` that the hub doesn't allow, or that its App can't create issues in. The
 *    jobs still work without them.
 * Throws if the code host or the token provider doesn't answer.
 */
export const checkOutpost = async (repo: string, outpost: OutpostConfig, hub: CheckHub): Promise<OutpostCheck> => {
  const warnings: string[] = [];
  const selectors = [
    ...Object.entries(outpost.triggers ?? {}).map(([id, trigger]) => [`The trigger ${id} can never run`, trigger] as const),
    ...Object.entries(outpost.jobs ?? {}).flatMap(([id, { pause, resume, stop }]) => [
      ...(pause ? [[`No event can pause the job ${id}`, pause] as const] : []),
      ...(resume ? [[`No event can resume the job ${id}`, resume] as const] : []),
      ...(stop && outpost.channels?.[stop.channel]?.provider === "github" ? [[`No event can stop the job ${id}`, stop] as const] : []),
    ]),
  ];
  for (const [effect, { channel }] of selectors) {
    const target = outpost.channels?.[channel];
    if (!target) continue;
    if (!hub.connections.includes(`${target.provider}/${target.connection}`)) {
      warnings.push(`${effect}, since the hub has no ${target.provider} connection named ${target.connection}.`);
    } else if (target.provider === hub.codeHost.provider && target.scope !== repo) {
      warnings.push(`${effect}, since its channel ${channel} is for ${target.scope}, and ${repo}'s outpost only gets ${repo}'s events.`);
    }
  }
  for (const [id, job] of Object.entries(outpost.jobs ?? {})) {
    if (job.stop && outpost.channels?.[job.stop.channel]?.provider !== "github") {
      warnings.push(`No event can stop the job ${id}, since stop takes only events on a GitHub issue.`);
    }
    const target = outpost.channels?.[job.channel];
    if (target?.provider !== "github" || target.scope !== repo || hub.codeHost.provider !== "github" ||
        target.connection !== hub.codeHost.connection || !hub.connections.includes(`github/${target.connection}`)) {
      return { warnings, problem: { error: `Job ${id} needs the GitHub code host's issue channel for ${repo}.` } };
    }
  }
  if (Object.keys(outpost.jobs ?? {}).length) {
    const problem = await hub.codeHost.channel.checkToken(repo, { contents: "write", pull_requests: "write", issues: "write", checks: "read" });
    if (problem) return { warnings, problem };
  }
  for (const [id, { issueRepos = [] }] of Object.entries(outpost.jobs ?? {})) {
    for (const target of issueRepos) {
      const to = issueRepo(hub.codeHost.issueRepos, repo, target);
      const problem = to
        ? await hub.codeHost.channel.checkToken(to, { issues: "write" })
        : { error: `Add it to the issueRepos of the hub's code host, from ${repo}.` };
      if (problem) warnings.push(`The job ${id} can't create issues in ${target}. ${problem.error}${problem.fix ? ` ${problem.fix}` : ""}`);
    }
  }
  const listed = new Set(Object.values(outpost.containers ?? {}).flatMap((container) => container.policies));
  for (const id of listed) {
    const policy = outpost.policies?.[id];
    if (!policy) continue;
    let problem: TokenProblem | undefined;
    if (policy.provider === hub.codeHost.provider) {
      const target = typeof policy.repo === "string" ? policy.repo : repo;
      problem = await hub.codeHost.channel.checkToken(target, policy.permissions as Record<string, "read" | "write">);
    } else {
      let provider: Pick<RemoteTokenProvider, "checkToken"> | undefined;
      try {
        provider = hub.tokenProvider(policy.provider);
      } catch (error) {
        problem = { error: message(error) };
      }
      problem ??= await provider?.checkToken({ repo, policy: id, entry: policy });
    }
    if (problem) return { problem: { ...problem, error: `The policy ${id} can't get a token. ${problem.error}` }, warnings };
  }
  return { warnings };
};
