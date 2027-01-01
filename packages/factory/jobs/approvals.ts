import type { JobState } from "./stores.ts";
import { find } from "./step.ts";

/**
 * Why the hub refuses to merge a pull request, or `undefined` if it can. It reads only the hub's record, so a workflow
 * can't make an approval up.
 *
 * An approval counts for the commit that it's about. It also counts after the hub itself merged the default branch into
 * that commit without a conflict, since that adds only what is already on the default branch. The two can still break
 * each other, so GitHub's checks must then pass on the merged commit.
 */
export const refusal = (made: JobState["made"], pull: string, approvals: string[]): string | undefined => {
  let version = find(made, pull, "pull");
  const { head } = version.candidate;
  const earlier = new Set<string>();
  while (version.mergedInto) {
    version = find(made, version.mergedInto, "pull");
    earlier.add(version.candidate.head);
  }
  const given = approvals.map((id) => find(made, id, "review", "command", "checks"));
  const counts = given.every(({ kind, commit, positive }) => positive && (commit === head || (kind !== "checks" && earlier.has(commit))));
  if (!given.length || !counts) return `The merge needs approvals of ${head}.`;
  if (given.some(({ commit }) => commit !== head) && !given.some(({ kind, commit }) => kind === "checks" && commit === head)) {
    return `The default branch was merged into the pull request after its review, so the merge needs GitHub's checks of ${head}.`;
  }
};
