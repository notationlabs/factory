import type { BuildCheck, FactoryStatus, SourceChange, SourceFiles, TokenProblem } from "@notation/factory/router";
import { appJwt } from "./app-jwt.ts";

const GITHUB_API = "https://api.github.com";

/** The most files, and the largest file, that `readDir` reads. */
const MAX_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;

/** GitHub's limit on an Actions variable's value is 48 KB, so long errors are cut. */
const MAX_ERROR_CHARS = 8000;

export type AppAuth = { appId: string; privateKey: string };

/** How long the router waits before each retry of a GitHub request. Tests empty the waits. */
export const githubRetry = { delays: [250, 1000] };

/** Statuses that Cloudflare answers when it couldn't connect to GitHub, so GitHub didn't get the request. */
const UNSENT = new Set([521, 522, 523, 525, 526]);

/**
 * Whether a request may be sent again after GitHub may have got it. A GET
 * changes nothing, and a second installation token does no harm. A second
 * comment or check run would show twice.
 */
const repeatable = (method: string, path: string) => method === "GET" || path.endsWith("/access_tokens");

export const github = async (
  method: string,
  path: string,
  token: string,
  { body, accept = "application/vnd.github+json" }: { body?: unknown; accept?: string } = {},
) => {
  const send = () =>
    fetch(`${GITHUB_API}${path}`, {
      method,
      headers: {
        Accept: accept,
        Authorization: `Bearer ${token}`,
        "User-Agent": "notation-factory-router",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const repeat = repeatable(method, path);
  for (const delay of githubRetry.delays) {
    try {
      const response = await send();
      if (!(UNSENT.has(response.status) || (repeat && response.status >= 500))) return response;
      await response.body?.cancel();
    } catch (error) {
      if (!repeat) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
  return send();
};

const ok = async (response: Response, what: string) => {
  if (!response.ok) {
    throw new Error(`GitHub ${what} failed with status ${response.status}: ${await response.text()}`);
  }
  return response;
};

/** An installation token for `repo` alone, with only `permissions`. */
export const repoToken = async (
  { appId, privateKey }: AppAuth,
  repo: string,
  permissions: Record<string, "read" | "write">,
) => {
  const jwt = await appJwt(appId, privateKey);
  const installation = (await (
    await ok(await github("GET", `/repos/${repo}/installation`, jwt), `GET /repos/${repo}/installation`)
  ).json()) as { id: number };
  const { token } = (await (
    await ok(
      await github("POST", `/app/installations/${installation.id}/access_tokens`, jwt, {
        body: { repositories: [repo.split("/")[1]], permissions },
      }),
      `POST /app/installations/${installation.id}/access_tokens`,
    )
  ).json()) as { token: string };
  return token;
};

type Levels = Record<string, "read" | "write">;

/** The permissions of `wanted` that `held` doesn't include, such as `checks: write`. Write includes read. */
const lacking = (held: Partial<Levels>, wanted: Levels) =>
  Object.entries(wanted)
    .filter(([name, level]) => held[name] !== "write" && held[name] !== level)
    .map(([name, level]) => `${name}: ${level}`);

/**
 * Why `repoToken` can't mint a token, and the page that fixes it:
 * 1. The App isn't installed on the repo.
 * 2. The installation is suspended.
 * 3. The App has the permission, but the installation's owner hasn't accepted it.
 * 4. The App doesn't have the permission. Only the hub's config fixes that, so there's no page.
 */
export const tokenProblem = async ({ appId, privateKey }: AppAuth, repo: string, permissions: Levels): Promise<TokenProblem | undefined> => {
  const jwt = await appJwt(appId, privateKey);
  const app = async () =>
    (await (await ok(await github("GET", "/app", jwt), "GET /app")).json()) as { slug: string; permissions: Partial<Levels> };
  const response = await github("GET", `/repos/${repo}/installation`, jwt);
  if (response.status === 404) {
    const { slug } = await app();
    return { error: `The GitHub App ${slug} isn't installed on ${repo}.`, fix: `https://github.com/apps/${slug}/installations/new` };
  }
  const installation = (await (await ok(response, `GET /repos/${repo}/installation`)).json()) as {
    html_url: string;
    suspended_at?: string | null;
    permissions: Partial<Levels>;
  };
  if (installation.suspended_at) {
    return { error: `The GitHub App's installation on ${repo} is suspended.`, fix: installation.html_url };
  }
  const missing = lacking(installation.permissions, permissions);
  if (!missing.length) return undefined;
  const { slug, permissions: held } = await app();
  const unset = lacking(held, permissions);
  if (unset.length) {
    return {
      error: `The GitHub App ${slug} doesn't have ${unset.join(", ")}. Add it to the permissions of the hub's github.Connection, and run \`factory infra up\`.`,
    };
  }
  return { error: `The GitHub App ${slug}'s installation on ${repo} hasn't accepted ${missing.join(", ")}.`, fix: installation.html_url };
};

/** A cached token this close to its expiry is minted again. GitHub's installation tokens last an hour. */
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

type TokenEntry = { expires: number; token: Promise<string>; value?: string };

const tokens = new Map<string, TokenEntry>();

/** How long the router keeps a repo's or an org's installation ID. */
const INSTALLATION_TTL_MS = 60 * 60 * 1000;

const installations = new Map<string, { expires: number; id: Promise<number | undefined> }>();

/** Empties the caches of installation tokens and installation IDs. For tests. */
export const forgetTokens = () => {
  tokens.clear();
  installations.clear();
};

/** Drops `token` from the cache, after GitHub answers 401 to it. */
const forgetToken = (token: string) => {
  for (const [key, entry] of tokens) if (entry.value === token) tokens.delete(key);
};

/**
 * The ID of the installation at `path`, such as `/repos/<repo>/installation`,
 * or undefined if GitHub answers 404. A found ID is kept for
 * `INSTALLATION_TTL_MS`, so a check doesn't sign a JWT and ask GitHub each
 * time. A 404 or a failure isn't kept.
 */
const installationId = (auth: AppAuth, path: string, now = Date.now()) => {
  const key = `${auth.appId}:${path}`;
  const hit = installations.get(key);
  if (hit && hit.expires > now) return hit.id;
  const entry = {
    expires: now + INSTALLATION_TTL_MS,
    id: (async () => {
      const response = await github("GET", path, await appJwt(auth.appId, auth.privateKey));
      if (response.status === 404) return undefined;
      return ((await (await ok(response, `GET ${path}`)).json()) as { id: number }).id;
    })(),
  };
  installations.set(key, entry);
  const drop = () => {
    if (installations.get(key) === entry) installations.delete(key);
  };
  entry.id.then((id) => id === undefined && drop(), drop);
  return entry.id;
};

/**
 * A token for every repo of the installation `installation`, with only
 * `permissions`, which the router uses itself. It is kept until 5 minutes
 * before it expires, so checks on many repos and people share one token. A
 * mint that fails isn't kept, and a token that GitHub answers 401 to is
 * dropped.
 */
const installationToken = (
  { appId, privateKey }: AppAuth,
  installation: number,
  permissions: Record<string, "read" | "write">,
  now = Date.now(),
) => {
  const key = `${appId}:${installation}:${JSON.stringify(Object.entries(permissions).sort())}`;
  const hit = tokens.get(key);
  if (hit && hit.expires - TOKEN_MARGIN_MS > now) return hit.token;
  const path = `/app/installations/${installation}/access_tokens`;
  // A mint in flight is shared, so its expiry counts as unknown until GitHub answers.
  const entry: TokenEntry = { expires: Infinity, token: Promise.resolve("") };
  entry.token = (async () => {
    const response = await github("POST", path, await appJwt(appId, privateKey), { body: { permissions } });
    // GitHub answers 422 when the installation doesn't hold a permission that the token asks for.
    if (response.status === 422 && permissions.members) {
      throw new Error(
        `The App's installation ${installation} doesn't have the organization permission Members read, which team() needs. Give the github.Connection permissions: { members: "read" }, deploy, and have the org's owner accept the new permission. GitHub said: ${await response.text()}`,
      );
    }
    const { token, expires_at } = (await (await ok(response, `POST ${path}`)).json()) as { token: string; expires_at?: string };
    entry.expires = expires_at ? Date.parse(expires_at) : 0;
    entry.value = token;
    return token;
  })();
  tokens.set(key, entry);
  entry.token.catch(() => {
    if (tokens.get(key) === entry) tokens.delete(key);
  });
  return entry.token;
};

/** `installationToken`, which drops the installation ID found at `path` if the mint fails, since the App may have been installed again. */
const mintFor = (auth: AppAuth, path: string, installation: number, permissions: Record<string, "read" | "write">) =>
  installationToken(auth, installation, permissions).catch((error: unknown) => {
    installations.delete(`${auth.appId}:${path}`);
    throw error;
  });

/**
 * A token with only `permissions` for every repo of the installation that
 * has `repo`, as `installationToken` keeps it. Only the router uses it.
 */
export const sharedRepoToken = async (auth: AppAuth, repo: string, permissions: Record<string, "read" | "write">) => {
  const path = `/repos/${repo}/installation`;
  const installation = await installationId(auth, path);
  if (installation === undefined) throw new Error(`GitHub GET ${path} failed with status 404, so the App isn't installed on ${repo}.`);
  return mintFor(auth, path, installation, permissions);
};

/**
 * Whether `login` is an active member of `team`, as `org/team-slug`. A team
 * in an org where the App isn't installed has no members that the App can
 * see. Asking needs the App's organization permission Members read.
 */
export const isTeamMember = async (auth: AppAuth, team: string, login: string) => {
  const [org = "", slug = ""] = team.split("/");
  const found = `/orgs/${encodeURIComponent(org)}/installation`;
  const installation = await installationId(auth, found);
  if (installation === undefined) return false;
  const token = await mintFor(auth, found, installation, { members: "read" });
  const path = `/orgs/${encodeURIComponent(org)}/teams/${encodeURIComponent(slug)}/memberships/${encodeURIComponent(login)}`;
  const response = await github("GET", path, token);
  if (response.status === 401) forgetToken(token);
  if (response.status === 404) return false;
  const { state } = (await (await ok(response, `GET ${path}`)).json()) as { state: string };
  return state === "active";
};

/** Roles that let a user push to a repo. */
export const PUSH_ROLES = new Set(["admin", "maintain", "write"]);

/**
 * `login`'s role on `repo`, asked of GitHub: `admin`, `maintain`, `write`,
 * `triage`, `read`, an org's custom role, or `none`.
 */
export const role = async (token: string, repo: string, login: string): Promise<string> => {
  const path = `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`;
  const response = await github("GET", path, token);
  // A cached installation token that GitHub no longer takes is minted again next time.
  if (response.status === 401) forgetToken(token);
  if (response.status === 404) return "none";
  const { permission, role_name } = (await (await ok(response, `GET ${path}`)).json()) as {
    permission: string;
    role_name?: string;
  };
  return role_name || permission;
};

/**
 * The files under `dir` in `repo` at `ref`, or at the default branch's head:
 * 1. Resolves the ref to a commit and its tree.
 * 2. Lists the tree, and keeps the files under `dir`.
 * 3. Reads each file as text, and notes which are executable.
 */
export const readDir = async (
  auth: AppAuth,
  repo: string,
  dir: string,
  ref?: string,
): Promise<SourceFiles> => {
  const token = await repoToken(auth, repo, { contents: "read" });
  const branch =
    ref ??
    ((await (await ok(await github("GET", `/repos/${repo}`, token), `GET /repos/${repo}`)).json()) as {
      default_branch: string;
    }).default_branch;
  const commit = (await (
    await ok(await github("GET", `/repos/${repo}/commits/${encodeURIComponent(branch)}`, token), `GET /repos/${repo}/commits/${branch}`)
  ).json()) as { sha: string; commit: { tree: { sha: string } } };
  const tree = (await (
    await ok(
      await github("GET", `/repos/${repo}/git/trees/${commit.commit.tree.sha}?recursive=1`, token),
      `GET /repos/${repo}/git/trees`,
    )
  ).json()) as { truncated: boolean; tree: { path: string; mode: string; type: string; sha: string; size?: number }[] };
  const prefix = `${dir}/`;
  const blobs = tree.tree.filter((e) => e.type === "blob" && e.path.startsWith(prefix));
  if (tree.truncated && blobs.length === 0) {
    throw new Error(`${repo}'s tree is too large for GitHub to list in one response.`);
  }
  if (blobs.length > MAX_FILES) {
    throw new Error(`${repo} has ${blobs.length} files in ${dir}/. The most the hub reads is ${MAX_FILES}.`);
  }
  const files: Record<string, string> = {};
  const executables: string[] = [];
  for (const blob of blobs) {
    if ((blob.size ?? 0) > MAX_FILE_BYTES) {
      throw new Error(`${blob.path} is larger than ${MAX_FILE_BYTES / 1024} KB.`);
    }
    const response = await ok(
      await github("GET", `/repos/${repo}/git/blobs/${blob.sha}`, token, { accept: "application/vnd.github.raw+json" }),
      `GET /repos/${repo}/git/blobs/${blob.sha}`,
    );
    const path = blob.path.slice(prefix.length);
    files[path] = await response.text();
    if (blob.mode === "100755") executables.push(path);
  }
  return { ref: commit.sha, files, ...(executables.length && { executables }) };
};

const STATUS_VARIABLE = "FACTORY_STATUS";

/** Writes `status` to the repo's `FACTORY_STATUS` Actions variable, as JSON. */
export const writeStatus = async (auth: AppAuth, repo: string, status: FactoryStatus) => {
  const token = await repoToken(auth, repo, { actions_variables: "write" });
  const value = JSON.stringify({
    ...status,
    ...(status.error ? { error: status.error.slice(0, MAX_ERROR_CHARS) } : {}),
  });
  const updated = await github("PATCH", `/repos/${repo}/actions/variables/${STATUS_VARIABLE}`, token, {
    body: { name: STATUS_VARIABLE, value },
  });
  if (updated.status !== 404) return void (await ok(updated, `PATCH ${STATUS_VARIABLE} on ${repo}`));
  await ok(
    await github("POST", `/repos/${repo}/actions/variables`, token, { body: { name: STATUS_VARIABLE, value } }),
    `POST ${STATUS_VARIABLE} on ${repo}`,
  );
};

/**
 * Creates or updates the App's check run named `check.name` on commit `ref`.
 * A finished check gets the conclusion of its state.
 */
export const writeCheck = async (auth: AppAuth, repo: string, ref: string, check: BuildCheck) => {
  const token = await repoToken(auth, repo, { checks: "write" });
  const listed = (await (
    await ok(
      await github("GET", `/repos/${repo}/commits/${ref}/check-runs?check_name=${encodeURIComponent(check.name)}&app_id=${auth.appId}`, token),
      `GET /repos/${repo}/commits/${ref}/check-runs`,
    )
  ).json()) as { check_runs: { id: number }[] };
  const done = check.state !== "queued" && check.state !== "in_progress";
  const body = {
    name: check.name,
    head_sha: ref,
    status: done ? "completed" : check.state,
    ...(done && { conclusion: check.state }),
    ...(check.url && { details_url: check.url }),
    ...(check.summary && { output: { title: check.name, summary: check.summary } }),
  };
  const [run] = listed.check_runs;
  if (run) {
    await ok(await github("PATCH", `/repos/${repo}/check-runs/${run.id}`, token, { body }), `PATCH /repos/${repo}/check-runs/${run.id}`);
  } else {
    await ok(await github("POST", `/repos/${repo}/check-runs`, token, { body }), `POST /repos/${repo}/check-runs`);
  }
};

/** A comment on an issue or a pull request, as GitHub's API returns it. */
export type IssueComment = {
  id: number;
  body?: string | null;
  user?: { login: string; type?: string };
  performed_via_github_app?: { id: number } | null;
};

/** An issue's or a pull request's opening post. */
export const issuePost = async (auth: AppAuth, repo: string, issue: number) => {
  const token = await repoToken(auth, repo, { issues: "read" });
  const path = `/repos/${repo}/issues/${issue}`;
  return (await (await ok(await github("GET", path, token), `GET ${path}`)).json()) as Omit<IssueComment, "id">;
};

/**
 * Who completed `labels` on a new issue, and when, as of the event that `added` another label. An issue that isn't new can
 * have more events than this reads. GitHub can list an event a moment after it sends its webhook, so this asks a few times,
 * and throws if the list still doesn't explain the labels.
 */
export const labelledBy = async (
  auth: AppAuth, repo: string, issue: number, labels: string[], added: { label: string; login: string; at: number },
) => {
  const token = await repoToken(auth, repo, { issues: "read" });
  const path = `/repos/${repo}/issues/${issue}/events?per_page=100`;
  type LabelEvent = { event: string; created_at: string; label?: { name: string }; actor?: IssueComment["user"] };
  const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();
  for (let attempt = 1; ; attempt++) {
    const events = ((await (await ok(await github("GET", path, token), `GET ${path}`)).json()) as LabelEvent[])
      .filter(({ event }) => event === "labeled" || event === "unlabeled");
    const matches = events.filter(({ event, label, actor }) => event === "labeled" && same(label?.name, added.label) && same(actor?.login, added.login));
    const trigger = matches.filter(({ created_at }) => Date.parse(created_at) <= added.at).at(-1) ?? matches[0];
    // The times are in seconds, so only the order of the list says what happened first.
    const end = trigger ? events.indexOf(trigger) : -1;
    const completed = labels.map((name) => {
      const changes = events.filter(({ label }) => same(label?.name, name));
      const before = changes.filter((change) => events.indexOf(change) < end).at(-1);
      // The labels that an issue opens with are all on it before the first event.
      const change = before?.event === "labeled" ? before : changes.find((change) => events.indexOf(change) > end);
      return change?.event === "labeled" ? events.indexOf(change) : -1;
    });
    if (trigger && !completed.includes(-1)) {
      const { actor, created_at } = events[Math.max(...completed)]!;
      return { user: actor, at: Date.parse(created_at) };
    }
    if (attempt === 3) throw new Error(`GitHub doesn't list who added the labels of ${repo}#${issue}.`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
};

// GitHub uses /issues for both kinds of comment but checks pull_requests
// permission when the number belongs to a pull request.
type CommentTarget = { issue: number; pullRequest?: boolean };

/** The comments on an issue or a pull request, oldest first. */
export const issueComments = async (auth: AppAuth, repo: string, { issue, pullRequest }: CommentTarget) => {
  const token = await repoToken(auth, repo, pullRequest ? { pull_requests: "read" } : { issues: "read" });
  const all: IssueComment[] = [];
  for (let page = 1; ; page++) {
    const path = `/repos/${repo}/issues/${issue}/comments?per_page=100&page=${page}`;
    const batch = (await (await ok(await github("GET", path, token), `GET ${path}`)).json()) as IssueComment[];
    all.push(...batch);
    if (batch.length < 100) return all;
  }
};

/** GitHub's limit on the body of a comment or an issue. */
export const MAX_COMMENT_CHARS = 65536;

const CUT = "\n\n…(cut)";

/**
 * `body`, then `footer` after a blank line, in at most `MAX_COMMENT_CHARS`.
 * A body that is too long is cut, and the footer is kept whole.
 */
export const commentText = (body: string, footer?: string) => {
  const tail = footer ? `\n\n${footer}` : "";
  const room = MAX_COMMENT_CHARS - tail.length;
  return `${body.length > room ? `${body.slice(0, Math.max(0, room - CUT.length))}${CUT}` : body}${tail}`;
};

/**
 * Comments `body`, then `footer`, on an issue or a pull request, as the
 * App, or replaces the body of the App's comment `replace` on it. If that
 * comment is gone, it comments anew. Resolves to the comment's id.
 */
export const comment = async (auth: AppAuth, repo: string, { issue, pullRequest }: CommentTarget, body: string, replace?: number, footer?: string) => {
  const token = await repoToken(auth, repo, pullRequest ? { pull_requests: "write" } : { issues: "write" });
  const text = commentText(body, footer);
  if (replace !== undefined) {
    const path = `/repos/${repo}/issues/comments/${replace}`;
    const response = await github("PATCH", path, token, { body: { body: text } });
    if (response.status !== 404) {
      await ok(response, `PATCH ${path}`);
      return replace;
    }
  }
  const path = `/repos/${repo}/issues/${issue}/comments`;
  const response = await ok(await github("POST", path, token, { body: { body: text } }), `POST ${path}`);
  return ((await response.json()) as { id: number }).id;
};

/** Deletes a comment. A comment that's gone already is no error. */
export const deleteComment = async (auth: AppAuth, repo: string, id: number) => {
  const token = await repoToken(auth, repo, { issues: "write" });
  const path = `/repos/${repo}/issues/comments/${id}`;
  const response = await github("DELETE", path, token);
  if (response.status !== 404) await ok(response, `DELETE ${path}`);
};

/** Reacts with 👀 to a comment, or to an issue's opening post if there's no `comment`. */
export const reactEyes = async (auth: AppAuth, repo: string, target: { issue: number; comment?: number }) => {
  const token = await repoToken(auth, repo, { issues: "write" });
  const path =
    target.comment === undefined
      ? `/repos/${repo}/issues/${target.issue}/reactions`
      : `/repos/${repo}/issues/comments/${target.comment}/reactions`;
  await ok(await github("POST", path, token, { body: { content: "eyes" } }), `POST ${path}`);
};

/**
 * Removes the App's 👀 from a comment, or from an issue's opening post if
 * there's no `comment`.
 */
export const unreactEyes = async (auth: AppAuth, repo: string, target: { issue: number; comment?: number }) => {
  const token = await repoToken(auth, repo, { issues: "write" });
  const path =
    target.comment === undefined
      ? `/repos/${repo}/issues/${target.issue}/reactions`
      : `/repos/${repo}/issues/comments/${target.comment}/reactions`;
  // GitHub answers a reaction that the App has made already with that reaction, so this finds its id without listing every reaction.
  const response = await ok(await github("POST", path, token, { body: { content: "eyes" } }), `POST ${path}`);
  const { id } = (await response.json()) as { id: number };
  await ok(await github("DELETE", `${path}/${id}`, token), `DELETE ${path}/${id}`);
};

/** Adds labels to an issue or a pull request. GitHub creates a label that the repo doesn't have yet. */
export const addLabels = async (auth: AppAuth, repo: string, issue: number, labels: string[]) => {
  const token = await repoToken(auth, repo, { issues: "write" });
  const path = `/repos/${repo}/issues/${issue}/labels`;
  await ok(await github("POST", path, token, { body: { labels } }), `POST ${path}`);
};

/** Removes a label from an issue or a pull request. A label that the issue doesn't have is no error. */
export const removeLabel = async (auth: AppAuth, repo: string, issue: number, label: string) => {
  const token = await repoToken(auth, repo, { issues: "write" });
  const path = `/repos/${repo}/issues/${issue}/labels/${encodeURIComponent(label)}`;
  const response = await github("DELETE", path, token);
  if (response.status !== 404) await ok(response, `DELETE ${path}`);
};

const fullNames = (repos: { full_name: string }[] | undefined) => (repos ?? []).map((r) => r.full_name);

/**
 * The repos whose outposts a delivery changes:
 * - a push to the default branch, at the pushed commit
 * - an install or unsuspend, newly accepted permissions, and repos added to an install, at the default branch
 * - an uninstall or suspend, and repos removed from an install, which the hub can no longer read
 */
export const sourceChanges = (event: string, payload: any): SourceChange[] | undefined => {
  if (event === "push") {
    const repo = payload.repository;
    if (!repo || payload.deleted || payload.ref !== `refs/heads/${repo.default_branch}`) return undefined;
    return [{ repo: repo.full_name, ref: payload.after }];
  }
  if (event === "installation") {
    const repos = fullNames(payload.repositories);
    if (["created", "unsuspend", "new_permissions_accepted"].includes(payload.action)) return repos.map((repo) => ({ repo }));
    if (payload.action === "deleted" || payload.action === "suspend") {
      return repos.map((repo) => ({ repo, removed: true }));
    }
    return undefined;
  }
  if (event === "installation_repositories") {
    return [
      ...fullNames(payload.repositories_added).map((repo) => ({ repo })),
      ...fullNames(payload.repositories_removed).map((repo) => ({ repo, removed: true })),
    ];
  }
  return undefined;
};

/** Every repo of the installation `installation`, as `owner/name`. */
export const installationRepos = async (auth: AppAuth, installation: number) => {
  const { token } = (await (
    await ok(
      await github("POST", `/app/installations/${installation}/access_tokens`, await appJwt(auth.appId, auth.privateKey), {
        body: { permissions: { metadata: "read" } },
      }),
      `POST /app/installations/${installation}/access_tokens`,
    )
  ).json()) as { token: string };
  const repos: string[] = [];
  for (let page = 1; ; page++) {
    const path = `/installation/repositories?per_page=100&page=${page}`;
    const batch = (await (await ok(await github("GET", path, token), `GET ${path}`)).json()) as {
      repositories: { full_name: string }[];
    };
    repos.push(...fullNames(batch.repositories));
    if (batch.repositories.length < 100) return repos;
  }
};

/** Every repo of every installation of the App that isn't suspended, as `owner/name`. */
export const installedRepos = async (auth: AppAuth) => {
  const jwt = await appJwt(auth.appId, auth.privateKey);
  const installations: { id: number; suspended_at?: string | null }[] = [];
  for (let page = 1; ; page++) {
    const path = `/app/installations?per_page=100&page=${page}`;
    const batch = (await (await ok(await github("GET", path, jwt), `GET ${path}`)).json()) as typeof installations;
    installations.push(...batch);
    if (batch.length < 100) break;
  }
  const repos: string[] = [];
  for (const { id, suspended_at } of installations) if (!suspended_at) repos.push(...(await installationRepos(auth, id)));
  return repos;
};
