import type { StepRunner } from "@notation/durable";
import { callHub, type Change, type CommandResult, type Made, type Review } from "@notation/factory/steps";

export type BaseCommit = Made & { readonly branch: string; readonly sha: string };
export type PullRequest = Made & { readonly number: number; /** The commit's SHA. */ readonly head: string; /** The commit of the default branch that `head` includes. */ readonly base: string };
export type CheckResults = Made & {
  readonly commit: string;
  readonly passed: string[];
  readonly failed: string[];
  /** Whether the pull request conflicts with the default branch, which keeps GitHub from starting its checks. */
  readonly conflict: boolean;
};

/** Reads the latest commit of the default branch. */
export const base = (step: StepRunner, key: string) => callHub<BaseCommit>(step, key, "github.base", {});

/** Opens a pull request with the change, or updates the one that the change started from. */
export const publish = (step: StepRunner, key: string, change: Change, options: { title?: string; body?: string } = {}) =>
  callHub<PullRequest>(step, key, "github.publish", { ...options, change: change.id });

/** Waits up to two hours for GitHub Actions checks. */
export const checks = (step: StepRunner, key: string, pull: PullRequest, names: string[]) =>
  callHub<CheckResults>(step, key, "github.checks", { pull: pull.id, names });

/** Merges a commit of the default branch into the pull request, without an agent. A conflict changes nothing. */
export const update = (step: StepRunner, key: string, pull: PullRequest, base: BaseCommit) =>
  callHub<{ status: "merged"; pull: PullRequest } | { status: "conflict" }>(step, key, "github.update", { pull: pull.id, base: base.id });

/**
 * Fast-forwards the default branch to the pull request's exact commit. Resolves to `false` if the default branch has
 * moved. Each approval must be a positive result for that commit, or for the commit before `update`. After an `update`,
 * one of them must be the checks of the new commit.
 */
export const merge = (step: StepRunner, key: string, pull: PullRequest, approvals: (Review<string> | CommandResult | CheckResults)[]) =>
  callHub<boolean>(step, key, "github.merge", { pull: pull.id, approvals: approvals.map(({ id }) => id) });

/**
 * Creates an issue in another repo, as the hub's App. The job's `issueRepos` and the hub must both allow the repo.
 * `body` is markdown, which can come from an agent. The hub removes its mentions, HTML and references to issues, and adds
 * a link to the job's issue, and to `pull` if it's set.
 */
export const createIssue = (step: StepRunner, key: string, { pull, ...issue }: { repo: string; title: string; body: string; pull?: PullRequest }) =>
  callHub<{ readonly number: number; readonly url: string }>(step, key, "github.createIssue", { ...issue, ...(pull && { pull: pull.id }) });

/** Comments on the issue, or on a pull request of the job. */
export const comment = (step: StepRunner, key: string, text: string, { on }: { on?: PullRequest } = {}) =>
  callHub<null>(step, key, "github.comment", { text, ...(on && { on: on.id }) });
