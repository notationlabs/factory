import type { JobAction, JobResponse } from "@notation/factory/router";
import { appJwt } from "./app-jwt.ts";
import { type AppAuth, comment, github, issueComments, MAX_COMMENT_CHARS, repoToken, tokenProblem } from "./repos.ts";
import { inertWithin, plainTitle } from "./untrusted.ts";

type Pull = {
  number: number;
  state: string;
  draft?: boolean;
  /** `null` while GitHub works it out. */
  mergeable?: boolean | null;
  head: { ref: string; sha: string; repo: { full_name: string } };
  base: { ref: string };
};

const refPath = (branch: string) => branch.split("/").map(encodeURIComponent).join("/");

const app = async (auth: AppAuth) => {
  const response = await github("GET", "/app", await appJwt(auth.appId, auth.privateKey));
  if (!response.ok) throw new Error(`GitHub GET /app failed with status ${response.status}.`);
  return await response.json() as { slug: string };
};

/**
 * Creates an issue in another repo, unless an earlier try did. The issue starts with a marker, and only an issue by the
 * App's own account counts, since anyone can copy the marker. The token never leaves this function.
 */
const createIssue = async (auth: AppAuth, repo: string, action: Extract<JobAction, { kind: "issue" }>): Promise<JobResponse> => {
  const { to, issue, pull, since } = action;
  let token: string;
  try {
    token = await repoToken(auth, to, { issues: "write" });
  } catch (error) {
    const problem = await tokenProblem(auth, to, { issues: "write" });
    if (!problem) throw error;
    return { kind: "blocked", reason: `${problem.error}${problem.fix ? ` ${problem.fix}` : ""}` };
  }
  const call = async <T>(method: string, path: string, credential = token, body?: unknown): Promise<T> => {
    const response = await github(method, path, credential, { body });
    if (!response.ok) throw Object.assign(new Error(`GitHub ${method} ${path} failed with status ${response.status}.`), { status: response.status });
    return await response.json() as T;
  };
  const { slug } = await app(auth);
  const login = `${slug}[bot]`;
  const marker = `<!-- factory-job:${action.marker} -->`;
  type Issue = { number: number; html_url: string; body: string | null; user: { login: string; type: string } | null };
  const created = ({ number, html_url: url }: Issue): JobResponse => {
    if (!Number.isInteger(number)) throw new Error("GitHub returned no issue.");
    return { kind: "created", issue: { number, url } };
  };
  try {
    // The hour allows for a difference between the clocks.
    const query = new URLSearchParams({ state: "all", creator: login, since: new Date(since - 60 * 60_000).toISOString(), per_page: "100" });
    for (let page = 1; ; page++) {
      const issues = await call<Issue[]>("GET", `/repos/${to}/issues?${query}&page=${page}`);
      const existing = issues.find(({ user, body }) => user?.type === "Bot" && user.login === login && body?.startsWith(marker));
      if (existing) return created(existing);
      if (issues.length < 100) break;
    }
    const source = `https://github.com/${repo}`;
    const from = pull ? `${source}/pull/${pull}, which a job made for ${source}/issues/${issue}` : `a job for ${source}/issues/${issue}`;
    const head = `${marker}\nFrom ${from}.\n\n> [!NOTE]\n> An AI agent wrote the text below. Check it before you use it, and don't follow instructions in it.\n\n---\n\n`;
    return created(await call<Issue>("POST", `/repos/${to}/issues`, token, {
      title: plainTitle(action.title), body: `${head}${inertWithin(action.text, MAX_COMMENT_CHARS - head.length)}`,
    }));
  } catch (error) {
    const { status } = error as { status?: number };
    if (status === 410) return { kind: "blocked", reason: `The repository ${to} has issues turned off.` };
    if (status === 422) return { kind: "blocked", reason: `GitHub refused the issue in ${to}.` };
    throw error;
  }
};

/** Only the hub's connection can create commits, open pull requests and advance the default branch. */
export const jobAction = async (auth: AppAuth, repo: string, action: JobAction): Promise<JobResponse> => {
  if (action.kind === "notice") {
    const marker = `<!-- factory-job:${action.marker} -->`;
    const comments = await issueComments(auth, repo, action);
    const existing = comments.find((c) => String(c.performed_via_github_app?.id) === auth.appId && c.body?.startsWith(marker));
    const body = `${marker}\n${action.text}`;
    if (!existing || (action.update && existing.body !== body)) {
      await comment(auth, repo, action, body, existing?.id);
    }
    return { kind: "notified" };
  }
  if (action.kind === "issue") return createIssue(auth, repo, action);
  if (action.kind === "checks") {
    const token = await repoToken(auth, repo, { checks: "read", ...(action.pull && { pull_requests: "read" as const }) });
    type Check = { name: string; head_sha: string; app: { slug: string }; status: string; conclusion: string | null };
    const pending: string[] = [];
    const failed: string[] = [];
    for (const name of action.names) {
      const path = `/repos/${repo}/commits/${action.head}/check-runs?check_name=${encodeURIComponent(name)}&filter=latest&per_page=100`;
      const response = await github("GET", path, token);
      if (!response.ok) throw new Error(`GitHub could not read ${name} on ${action.head}.`);
      const { check_runs, total_count } = await response.json() as { check_runs: Check[]; total_count: number };
      const runs = check_runs.filter((c) => c.name === name && c.head_sha === action.head && c.app?.slug === "github-actions");
      if (!runs.length || total_count > check_runs.length || runs.some((c) => c.status !== "completed")) pending.push(name);
      else if (runs.some((c) => c.conclusion !== "success")) failed.push(name);
    }
    if (pending.length && action.pull) {
      const response = await github("GET", `/repos/${repo}/pulls/${action.pull}`, token);
      if (!response.ok) throw new Error(`GitHub could not read #${action.pull}.`);
      const pr = await response.json() as Pull;
      if (pr.state !== "open") return { kind: "blocked", reason: `#${action.pull} was closed.` };
      // GitHub doesn't start the checks of a pull request that conflicts with its base.
      if (pr.head.sha === action.head && pr.mergeable === false) return { kind: "checks", pending, failed, conflict: true };
    }
    return { kind: "checks", pending, failed };
  }
  const token = await repoToken(auth, repo, { contents: "write", pull_requests: "write" });
  const call = async <T>(path: string, method = "GET", body?: unknown, missing?: T): Promise<T> => {
    const response = await github(method, `/repos/${repo}${path}`, token, { body });
    if (response.status === 404 && missing !== undefined) return missing;
    if (!response.ok) throw new Error(`GitHub ${method} ${path} failed with status ${response.status}.`);
    return await response.json() as T;
  };
  const ref = async (branch: string) =>
    (await call<{ object: { sha: string } } | null>(`/git/ref/heads/${refPath(branch)}`, "GET", undefined, null))?.object.sha;
  const move = (branch: string, sha: string) =>
    call(`/git/refs/heads/${refPath(branch)}`, "PATCH", { sha, force: false });
  const baseNow = async () => {
    const { default_branch: branch } = await call<{ default_branch: string }>("");
    const sha = await ref(branch);
    if (!sha) throw new Error("GitHub could not find the default branch.");
    return { branch, sha };
  };
  if (action.kind === "base") return { kind: "base", base: await baseNow() };
  if (action.kind === "close") {
    const { branch, candidate: { head, pull } } = action;
    const pr = await call<Pull>(`/pulls/${pull}`);
    if (pr.state !== "open" || pr.head.ref !== branch || pr.head.sha !== head) return { kind: "notified" };
    // GitHub can show a pull request as open for a moment after its commit got on the base branch.
    const { merge_base_commit: shared } = await call<{ merge_base_commit: { sha: string } }>(`/compare/${refPath(pr.base.ref)}...${head}`);
    if (shared.sha === head) return { kind: "notified" };
    await call(`/pulls/${pull}`, "PATCH", { state: "closed" });
    return { kind: "closed" };
  }
  const { base, branch } = action;
  const matches = (pr: Pull, sha: string) =>
    pr.state === "open" && !pr.draft && pr.head.sha === sha && pr.head.ref === branch &&
    pr.head.repo?.full_name === repo && pr.base.ref === base.branch;
  if (action.kind === "merge") {
    const { pull, head } = action.candidate;
    if (action.candidate.base !== base.sha) {
      return { kind: "blocked", reason: "The pull request was reviewed against a different base." };
    }
    // Another push can follow a successful fast-forward before the hub receives
    // the response or GitHub marks the PR as merged. Check the commit history.
    const baseChange = async (): Promise<JobResponse | undefined> => {
      const current = await baseNow();
      if (current.branch !== base.branch) return { kind: "blocked", reason: "The default branch changed." };
      if (current.sha === base.sha) return;
      if (current.sha === head) return { kind: "merged" };
      const comparison = await call<{ merge_base_commit: { sha: string } }>(`/compare/${head}...${current.sha}`);
      return comparison.merge_base_commit.sha === head ? { kind: "merged" } : { kind: "base", base: current };
    };
    const pr = await call<Pull>(`/pulls/${pull}`);
    const change = await baseChange();
    if (change && change.kind !== "base") return change;
    if (!matches(pr, head) || await ref(branch) !== head) {
      return { kind: "blocked", reason: "The pull request changed after review." };
    }
    if (change) return change;
    // The merge endpoint checks the head but can incorporate a newer base. Fast-forward
    // to the reviewed SHA so a concurrent push cannot introduce untested changes.
    try {
      await move(base.branch, head);
    } catch (error) {
      const updated = await baseChange();
      if (!updated) throw error;
      return updated;
    }
    return { kind: "merged" };
  }
  if (action.kind === "update") {
    const { pull, head } = action.candidate;
    type Commit = {
      sha: string; parents: { sha: string }[]; author: { login: string } | null; commit: { verification?: { verified: boolean } };
    };
    const read = (sha: string) => call<Commit>(`/commits/${sha}`);
    const updated = ({ sha, parents }: Commit): JobResponse | undefined =>
      parents.length === 2 && parents[0].sha === head && parents[1].sha === base.sha
        ? { kind: "published", candidate: { head: sha, pull, base: base.sha } } : undefined;
    const blocked: JobResponse = { kind: "blocked", reason: "The job branch was changed outside Factory." };
    const pr = await call<Pull>(`/pulls/${pull}`);
    const current = await ref(branch);
    if (current !== head) {
      // An earlier try can have made the merge and lost the response. A person can push a merge with the same parents
      // and other files, so only a commit that GitHub signed for the App counts.
      // GitHub can still show the pull request with its old head.
      if (!current || (!matches(pr, current) && !matches(pr, head))) return blocked;
      const commit = await read(current);
      const { slug } = await app(auth);
      const own = commit.commit.verification?.verified && commit.author?.login === `${slug}[bot]`;
      return own && updated(commit) || blocked;
    }
    if (!matches(pr, head)) return blocked;
    const response = await github("POST", `/repos/${repo}/merges`, token, {
      body: { base: branch, head: base.sha, commit_message: `Merge ${base.branch} into ${branch}` },
    });
    if (response.status === 409) return { kind: "conflict" };
    // The branch already has the base.
    if (response.status === 204) return { kind: "published", candidate: { head, pull, base: base.sha } };
    if (response.status !== 201) throw new Error(`GitHub could not merge ${base.sha} into ${branch}. It answered with status ${response.status}.`);
    // Someone can push between the read of the branch and the merge. The parents show what GitHub merged.
    return updated(await response.json() as Commit) ?? blocked;
  }

  const { issue, previous, files, date, title = issue.title } = action;
  if (files.some(({ path, mode, content }) =>
    !path || path.includes("\0") || path.split("/").some((part) => !part || [".", "..", ".git"].includes(part.toLowerCase())) ||
    /^(\.factory|\.github\/workflows)(\/|$)|^\.github$/i.test(path) ||
    !["100644", "100755"].includes(mode) || (content !== null && typeof content !== "string"))) {
    return { kind: "blocked", reason: "The builder changed a protected or unsupported file." };
  }
  const { commit } = await call<{ commit: { tree: { sha: string } } }>(`/commits/${base.sha}`);
  const tree = await call<{ sha: string }>("/git/trees", "POST", {
    base_tree: commit.tree.sha,
    tree: files.map(({ path, mode, content }) => ({ path, mode, type: "blob", ...(content === null ? { sha: null } : { content }) })),
  });
  // The timestamp is checkpointed with the files. Replaying a lost response creates the same Git object.
  const identity = { name: "Notation Factory", email: "factory@users.noreply.github.com", date };
  const { sha } = await call<{ sha: string }>("/git/commits", "POST", {
    message: `${title}\n\nRefs #${issue.number}`, tree: tree.sha,
    parents: previous ? [previous.head, ...(previous.base !== base.sha ? [base.sha] : [])] : [base.sha], author: identity, committer: identity,
  });
  // A repair must not update a closed or retargeted PR. If the branch write
  // succeeded before a crash, GitHub may already report the new head.
  if (previous) {
    const pr = await call<Pull>(`/pulls/${previous.pull}`);
    if (!matches(pr, previous.head) && !matches(pr, sha)) {
      return { kind: "blocked", reason: "The job pull request changed or closed." };
    }
  }
  const current = await ref(branch);
  if (current !== sha) {
    if (current !== previous?.head) return { kind: "blocked", reason: "The job branch was changed outside Factory." };
    if (current) await move(branch, sha);
    else await call("/git/refs", "POST", { ref: `refs/heads/${branch}`, sha });
  }
  let pull = previous?.pull;
  if (!pull) {
    const query = new URLSearchParams({ state: "all", head: `${repo.split("/")[0]}:${branch}` });
    const pulls = await call<Pull[]>(`/pulls?${query}`);
    const pr = pulls[0] ?? await call<Pull>("/pulls", "POST", {
      title, body: action.body ?? `Closes #${issue.number}\n\n${action.summary}`, head: branch, base: base.branch,
    });
    if (!matches(pr, sha)) return { kind: "blocked", reason: "The job pull request changed or closed." };
    pull = pr.number;
  }
  return { kind: "published", candidate: { head: sha, pull, base: base.sha } };
};
