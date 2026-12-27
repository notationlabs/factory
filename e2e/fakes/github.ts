import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { hmacHex } from "@notation/factory/router";
import { webhookSecret } from "@notation/factory-github/router";

type User = { login: string; id: number; type: "User" | "Bot" };
type Comment = { id: number; body: string; user: User; performed_via_github_app?: { id: number }; reactions: Map<number, string> };
type Issue = { number: number; title: string; body: string; state: string; user: User; labels: { name: string }[]; comments: Comment[]; reactions: Map<number, string> };

/** What a user may do on every repo, as GitHub's `role_name`. */
type Role = "admin" | "write" | "read";

const APP_ID = "123";
const BOT: User = { login: "factory[bot]", id: 1, type: "Bot" };

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ message: "Not Found" }, 404);

/**
 * GitHub's REST API for one App, in memory. `fetch` answers the requests that
 * the hub's channel sends, and throws for one that it doesn't know, so that a
 * test fails when the channel starts to call something new. Each repo's
 * commits and files come from a bare git repo at `<remotes>/<owner>/<name>.git`.
 */
export class FakeGithub {
  readonly app = {
    id: APP_ID,
    ...generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }),
  };
  /** Actions variables, by repo and name, such as `acme/api FACTORY_STATUS`. */
  readonly variables = new Map<string, string>();
  readonly #remotes: string;
  readonly #rootKey: string;
  readonly #roles: Record<string, Role>;
  readonly #issues = new Map<string, Issue>();
  beforeMerge?: () => void;
  readonly pulls = new Map<number, string>();
  #ids = 1000;

  constructor(options: { remotes: string; rootKey: string; roles: Record<string, Role> }) {
    this.#remotes = options.remotes;
    this.#rootKey = options.rootKey;
    this.#roles = options.roles;
  }

  git(repo: string, ...args: string[]) {
    return execFileSync("git", ["--git-dir", join(this.#remotes, `${repo}.git`), ...args], { stdio: "pipe" }).toString().trim();
  }

  issue(repo: string, number: number) {
    const issue = this.#issues.get(`${repo}#${number}`);
    if (!issue) throw new Error(`The fake GitHub has no issue ${repo}#${number}.`);
    return issue;
  }

  #user(login: string): User {
    return { login, id: Object.keys(this.#roles).indexOf(login) + 100, type: "User" };
  }

  openIssue(repo: string, number: number, login: string, title: string, body: string) {
    this.#issues.set(`${repo}#${number}`, {
      number, title, body, state: "open", user: this.#user(login), labels: [], comments: [], reactions: new Map(),
    });
  }

  /** The App's issues in a repo. */
  created(repo: string) {
    return [...this.#issues].flatMap(([key, issue]) => key.startsWith(`${repo}#`) && issue.user.login === BOT.login ? [issue] : []);
  }

  /** The webhook that GitHub sends when `login` comments on an issue. */
  comment(repo: string, number: number, login: string, body: string) {
    const issue = this.issue(repo, number);
    const comment: Comment = { id: ++this.#ids, body, user: this.#user(login), reactions: new Map() };
    issue.comments.push(comment);
    return this.webhook("issue_comment", { action: "created", issue, comment, sender: comment.user, repository: this.#repository(repo) });
  }

  /** The webhook that GitHub sends when `login` closes an issue. */
  closeIssue(repo: string, number: number, login: string) {
    const issue = this.issue(repo, number);
    issue.state = "closed";
    return this.webhook("issues", { action: "closed", issue, sender: this.#user(login), repository: this.#repository(repo) });
  }

  /** The webhook that GitHub sends when someone pushes the default branch. */
  push(repo: string) {
    return this.webhook("push", { ref: "refs/heads/main", after: this.git(repo, "rev-parse", "main"), repository: this.#repository(repo) });
  }

  #repository(repo: string) {
    return { full_name: repo, default_branch: "main" };
  }

  /** The headers and body of a delivery to the App's webhook, signed as GitHub signs it. */
  async webhook(event: string, payload: object) {
    const body = JSON.stringify(payload);
    return {
      method: "POST",
      headers: {
        "x-github-event": event,
        "x-github-delivery": crypto.randomUUID(),
        "x-github-hook-installation-target-id": APP_ID,
        "x-hub-signature-256": `sha256=${await hmacHex(await webhookSecret(this.#rootKey, APP_ID), body)}`,
      },
      body,
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const body = text ? JSON.parse(text) : undefined;
    const [, repo = "", rest = ""] = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)\/?(.*)$/) ?? [];
    const comments = rest.match(/^issues\/(\d+)\/comments$/);
    if (comments) {
      const token = request.headers.get("authorization")?.match(/^Bearer token-(.+)$/);
      const permission = this.pulls.has(Number(comments[1])) ? "pull_requests" : "issues";
      const level = token && JSON.parse(token[1])[permission];
      if (level !== "write" && !(request.method === "GET" && level === "read")) {
        return json({ message: "Resource not accessible by integration" }, 403);
      }
    }
    for (const [route, answer] of this.#routes(repo, body, url.searchParams.get("head"))) {
      const [method, pattern] = route.split(" ") as [string, string];
      const match = (repo ? rest : url.pathname).match(new RegExp(`^${pattern}$`));
      if (method === request.method && match) return answer(...match.slice(1).map(decodeURIComponent));
    }
    throw new Error(`The fake GitHub has no ${request.method} ${url.pathname}.`);
  }

  #routes(repo: string, body: any, head: string | null): [string, (...groups: string[]) => Response][] {
    if (!repo) return [["GET /app", () => json({ slug: "factory" })], ["POST /app/installations/7/access_tokens", () => json({ token: `token-${JSON.stringify(body.permissions)}`, expires_at: new Date(Date.now() + 3600_000) })]];
    const pull = (number: number, ref: string) => ({
      number, state: "open", base: { ref: "main" }, head: { ref, sha: this.git(repo, "rev-parse", ref), repo: { full_name: repo } },
    });
    const react = (reactions: Map<number, string>) => {
      const [found] = [...reactions].find(([, content]) => content === body.content) ?? [];
      const id = found ?? ++this.#ids;
      reactions.set(id, body.content);
      return json({ id }, 201);
    };
    const comments = () => [...this.#issues].filter(([key]) => key.startsWith(`${repo}#`)).flatMap(([, issue]) => issue.comments);
    const commentOf = (id: string) => comments().find((c) => c.id === Number(id));
    return [
      ["GET ", () => json({ default_branch: "main" })],
      ["GET commits/([^/]+)/check-runs", (sha) => json({
        total_count: 1,
        check_runs: [{ name: "integration-tests", head_sha: sha, app: { slug: "github-actions" }, status: "completed", conclusion: "success" }],
      })],
      ["GET compare/([a-f0-9]+)\\.\\.\\.([a-f0-9]+)", (from, to) => json({
        merge_base_commit: { sha: this.git(repo, "merge-base", from, to) },
      })],
      ["GET git/ref/heads/(.+)", (branch) => {
        try {
          return json({ object: { sha: this.git(repo, "rev-parse", `refs/heads/${branch}`) } });
        } catch {
          return notFound();
        }
      }],
      ["POST git/refs", () => {
        this.git(repo, "update-ref", body.ref, body.sha, "");
        return json({}, 201);
      }],
      ["PATCH git/refs/heads/(.+)", (branch) => {
        if (body.force !== false) throw new Error("Forced branch update");
        if (branch === "main") this.beforeMerge?.();
        try {
          this.git(repo, "merge-base", "--is-ancestor", branch, body.sha);
        } catch {
          return json({ message: "Update is not a fast forward" }, 422);
        }
        this.git(repo, "update-ref", `refs/heads/${branch}`, body.sha);
        return json({});
      }],
      ["POST git/trees", () => {
        const run = (args: string[], input?: string) => execFileSync("git", ["--git-dir", join(this.#remotes, `${repo}.git`), ...args],
          { input, stdio: "pipe" }).toString().trim();
        run(["read-tree", body.base_tree]);
        for (const file of body.tree) {
          if (file.sha === null) run(["update-index", "--force-remove", file.path]);
          else run(["update-index", "--add", "--cacheinfo", file.mode, run(["hash-object", "-w", "--stdin"], file.content), file.path]);
        }
        return json({ sha: run(["write-tree"]) });
      }],
      ["POST git/commits", () => {
        const sha = execFileSync("git", [
          "--git-dir", join(this.#remotes, `${repo}.git`), "-c", "user.name=t", "-c", "user.email=t@t",
          "commit-tree", body.tree, ...body.parents.flatMap((parent: string) => ["-p", parent]), "-m", body.message,
        ], { env: { ...process.env, GIT_AUTHOR_DATE: body.author.date, GIT_COMMITTER_DATE: body.committer.date } }).toString().trim();
        return json({ sha });
      }],
      ["POST pulls", () => {
        const number = ++this.#ids;
        this.pulls.set(number, body.head);
        this.openIssue(repo, number, BOT.login, body.title, body.body);
        return json(pull(number, body.head));
      }],
      ["GET pulls", () => json([...this.pulls].filter(([, ref]) => head === `${repo.split("/")[0]}:${ref}`).map(([number, ref]) => pull(number, ref)))],
      ["GET pulls/(\\d+)", (id) => json(pull(Number(id), this.pulls.get(Number(id))!))],
      ["GET installation", () => json({ id: 7, permissions: { contents: "write", issues: "write", pull_requests: "write", checks: "write" } })],
      ["GET collaborators/([^/]+)/permission", (login = "") => {
        const role = this.#roles[login];
        return role ? json({ permission: role, role_name: role }) : notFound();
      }],
      ["GET commits/([^/]+)", (ref = "") => {
        const [sha, tree] = this.git(repo, "show", "-s", "--format=%H %T", ref).split(" ");
        return json({ sha, commit: { tree: { sha: tree } } });
      }],
      ["GET git/trees/(\\w+)", (sha = "") => json({
        truncated: false,
        tree: this.git(repo, "ls-tree", "-r", "-l", sha).split("\n").map((line) => {
          const [, mode, type, blob, size, path] = line.match(/^(\d+) (\w+) (\w+) +(\S+)\t(.*)$/)!;
          return { mode, type, sha: blob, size: Number(size), path };
        }),
      })],
      ["GET git/blobs/(\\w+)", (sha = "") => new Response(this.git(repo, "cat-file", "blob", sha))],
      ["PATCH actions/variables/(\\w+)", (name = "") => {
        if (!this.variables.has(`${repo} ${name}`)) return notFound();
        this.variables.set(`${repo} ${name}`, body.value);
        return new Response(null, { status: 204 });
      }],
      ["POST actions/variables", () => {
        this.variables.set(`${repo} ${body.name}`, body.value);
        return json({}, 201);
      }],
      ["GET issues", () => json([...this.#issues].filter(([key, { user }]) => key.startsWith(`${repo}#`) && user.login === BOT.login).map(([, issue]) => issue))],
      ["POST issues", () => {
        const number = ++this.#ids;
        this.openIssue(repo, number, BOT.login, body.title, body.body);
        this.issue(repo, number).user = BOT;
        return json({ ...this.issue(repo, number), html_url: `https://github.com/${repo}/issues/${number}` }, 201);
      }],
      ["GET issues/(\\d+)", (number = "") => json(this.issue(repo, Number(number)))],
      ["GET issues/(\\d+)/events", (number = "") => {
        const { labels, user } = this.issue(repo, Number(number));
        return json(labels.map((label) => ({ event: "labeled", created_at: "2026-01-01T00:00:00Z", label, actor: user })));
      }],
      ["GET issues/(\\d+)/comments", (number = "") => json(this.issue(repo, Number(number)).comments)],
      ["POST issues/(\\d+)/comments", (number = "") => {
        const comment: Comment = { id: ++this.#ids, body: body.body, user: BOT, performed_via_github_app: { id: Number(APP_ID) }, reactions: new Map() };
        this.issue(repo, Number(number)).comments.push(comment);
        return json(comment, 201);
      }],
      ["PATCH issues/comments/(\\d+)", (id = "") => {
        const comment = commentOf(id);
        if (!comment) return notFound();
        comment.body = body.body;
        return json(comment);
      }],
      ["POST issues/(\\d+)/labels", (number = "") => {
        this.issue(repo, Number(number)).labels.push(...body.labels.map((name: string) => ({ name })));
        return json([]);
      }],
      ["DELETE issues/(\\d+)/labels/(.+)", (number = "", label = "") => {
        const issue = this.issue(repo, Number(number));
        issue.labels = issue.labels.filter(({ name }) => name !== label);
        return json([]);
      }],
      ["POST issues/comments/(\\d+)/reactions", (id = "") => react(commentOf(id)!.reactions)],
      ["DELETE issues/comments/(\\d+)/reactions/(\\d+)", (id = "", reaction = "") => {
        commentOf(id)!.reactions.delete(Number(reaction));
        return new Response(null, { status: 204 });
      }],
    ];
  }
}
