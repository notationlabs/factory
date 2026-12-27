import type { IssueRepo, RepoPattern } from "../contracts/router.ts";

/** Whether `name` is a repo's full name, such as `acme/api`. */
export const isRepoName = (name: string) => /^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(name);

/** Whether `repo`, as `owner/name`, matches one of `allow`. A pattern without `repo` matches every repo of its owner. Case doesn't matter. */
export const allowsRepo = (allow: RepoPattern[], repo: string) => {
  const [owner, name] = repo.toLowerCase().split("/");
  return allow.some(
    (p) => p.owner.toLowerCase() === owner && (!p.repo || p.repo.toLowerCase() === name),
  );
};

/** The repo named `repo` if the hub's `issueRepos` lets jobs of the repo `from` create issues in it. */
export const issueRepo = (issueRepos: IssueRepo[] | undefined, from: string, repo: string) =>
  issueRepos?.find((entry) => entry.repo.toLowerCase() === repo.toLowerCase() && allowsRepo(entry.from, from))?.repo;

/** Whether some repo matches a pattern in `a` and a pattern in `b`. */
export const reposOverlap = (a: RepoPattern[], b: RepoPattern[]) =>
  a.some((p) =>
    b.some(
      (q) =>
        p.owner.toLowerCase() === q.owner.toLowerCase() &&
        (!p.repo || !q.repo || p.repo.toLowerCase() === q.repo.toLowerCase()),
    ),
  );
