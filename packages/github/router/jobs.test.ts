import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import type { JobAction } from "@notation/factory/router";
import { jobAction } from "./jobs.ts";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});
const repo = "acme/api";
const act = (action: JobAction) => jobAction({ appId: "7", privateKey }, repo, action);
const base = { branch: "main", sha: "original" };
const branch = "factory/job-1";
const publish: Extract<JobAction, { kind: "publish" }> = {
  kind: "publish", base, branch, summary: "Added a resource.", issue: { number: 1, title: "Add a resource", body: "" },
  files: [{ path: "source.ts", mode: "100644", content: "first\n" }], date: "2026-01-01T00:00:00.000Z",
};
const merge = { kind: "merge", branch, base, candidate: { head: "approved", base: base.sha, pull: 8 } } as const;
const pull = { number: 8, state: "open", head: { ref: branch, sha: "approved", repo: { full_name: repo } }, base: { ref: "main" } };

const mockGitHub = (route: (path: string, body: any) => Response) => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/installation")) return Response.json({ id: 1 });
    if (path.endsWith("/access_tokens")) return Response.json({ token: "token" });
    const body = await request.text();
    return route(`${request.method} ${path.slice(("/repos/" + repo).length)}`, body && JSON.parse(body));
  }) as typeof fetch;
  return () => { globalThis.fetch = real; };
};

test("lost responses after branch, pull request and comment creation do not duplicate writes", async (t) => {
  const writes: string[] = [];
  let commit: unknown;
  t.after(mockGitHub((path, body) => {
    switch (path) {
      case "GET /commits/original": return Response.json({ commit: { tree: { sha: "base-tree" } } });
      case "POST /git/trees": return Response.json({ sha: "tree" });
      case "POST /git/commits":
        commit ??= body;
        assert.deepEqual(body, commit);
        return Response.json({ sha: "approved" });
      case "GET /git/ref/heads/factory/job-1":
        return writes.includes("branch") ? Response.json({ object: { sha: "approved" } }) : new Response(null, { status: 404 });
      case "POST /git/refs": writes.push("branch"); break;
      case "GET /pulls": return Response.json(writes.includes("pull") ? [pull] : []);
      case "POST /pulls":
        assert.equal(body.body, "Closes #1\n\nAdded a resource.");
        writes.push("pull");
        break;
      case "GET /issues/1/comments":
        return Response.json(writes.includes("comment") ? [{ performed_via_github_app: { id: 7 }, body: "<!-- factory-job:key -->" }] : []);
      case "POST /issues/1/comments": writes.push("comment"); break;
      default: throw new Error(path);
    }
    throw new Error("connection lost");
  }));
  await assert.rejects(act(publish), /connection lost/);
  await assert.rejects(act(publish), /connection lost/);
  assert.deepEqual(await act(publish), { kind: "published", candidate: merge.candidate });
  const notice = { kind: "notice", issue: 1, marker: "key", text: "merged" } as const;
  await assert.rejects(act(notice), /connection lost/);
  assert.deepEqual(await act(notice), { kind: "notified" });
  assert.deepEqual(writes, ["branch", "pull", "comment"]);
});

test("changed PR heads and protected files cannot reach the default branch", async (t) => {
  t.after(mockGitHub((path) => {
    if (path === "GET /pulls/8") return Response.json({ ...pull, head: { ...pull.head, sha: "substituted" } });
    if (path === "GET ") return Response.json({ default_branch: "main" });
    if (path === "GET /git/ref/heads/main") return Response.json({ object: { sha: "original" } });
    throw new Error(path);
  }));
  assert.equal((await act(merge)).kind, "blocked");
  assert.deepEqual(await act({ ...merge, candidate: { ...merge.candidate, base: "different" } }), {
    kind: "blocked", reason: "The pull request was reviewed against a different base.",
  });
  for (const path of [".factory/prompts/review.md", ".github/workflows/ci.yml", ".github", "../outside", "nested/.GIT/config", "a\0b"]) {
    assert.equal((await act({ ...publish, files: [{ ...publish.files[0], path }] })).kind, "blocked");
  }
});

test("a lost merge response is reconciled against the exact approved commit", async (t) => {
  let main = "original";
  let writes = 0;
  t.after(mockGitHub((path, body) => {
    if (path === "GET /pulls/8") return Response.json(pull);
    if (path === "GET ") return Response.json({ default_branch: "main" });
    if (path === "GET /git/ref/heads/main") return Response.json({ object: { sha: main } });
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "approved" } });
    if (path === "PATCH /git/refs/heads/main") {
      assert.deepEqual(body, { sha: "approved", force: false });
      writes++;
      main = body.sha;
      throw new Error("connection lost");
    }
    throw new Error(path);
  }));
  assert.equal((await act(merge)).kind, "merged");
  assert.equal((await act(merge)).kind, "merged");
  assert.equal(writes, 1);
});

test("only successful GitHub Actions checks on the candidate count", async (t) => {
  const check = { name: "CI", head_sha: "approved", app: { slug: "github-actions" }, status: "completed", conclusion: "success" };
  let runs = [check];
  t.after(mockGitHub(() => Response.json({ check_runs: runs, total_count: runs.length })));
  const read = () => act({ kind: "checks", names: ["CI"], head: "approved" });
  assert.deepEqual(await read(), { kind: "checks", pending: [], failed: [] });
  for (const conclusion of ["failure", "skipped", "cancelled", "neutral"]) {
    runs = [{ ...check, conclusion }];
    assert.deepEqual(await read(), { kind: "checks", pending: [], failed: ["CI"] });
  }
  for (const other of [{ status: "queued" }, { app: { slug: "other" } }, { head_sha: "stale" }]) {
    runs = [{ ...check, ...other }];
    assert.deepEqual(await read(), { kind: "checks", pending: ["CI"], failed: [] });
  }
});

test("a repair checks the existing pull request before updating its branch and survives a lost response", async (t) => {
  let pr = pull;
  let head = pull.head.sha;
  let writes = 0;
  const repair = { ...publish, previous: merge.candidate };
  t.after(mockGitHub((path, body) => {
    switch (path) {
      case "GET /commits/original": return Response.json({ commit: { tree: { sha: "base-tree" } } });
      case "POST /git/trees": return Response.json({ sha: "tree" });
      case "POST /git/commits":
        assert.deepEqual(body.parents, ["approved"]);
        return Response.json({ sha: "repaired" });
      case "GET /pulls/8": return Response.json(pr);
      case "GET /git/ref/heads/factory/job-1": return Response.json({ object: { sha: head } });
      case "PATCH /git/refs/heads/factory/job-1":
        assert.deepEqual(body, { sha: "repaired", force: false });
        writes++;
        head = body.sha;
        throw new Error("connection lost");
      default: throw new Error(path);
    }
  }));
  for (const changed of [{ state: "closed" }, { draft: true }, { base: { ref: "staging" } }]) {
    pr = { ...pull, ...changed };
    assert.equal((await act(repair)).kind, "blocked");
    assert.equal(writes, 0);
  }
  pr = pull;
  await assert.rejects(act(repair), /connection lost/);
  const expected = { kind: "published", candidate: { ...merge.candidate, head: "repaired" } };
  assert.deepEqual(await act(repair), expected);
  pr = { ...pull, head: { ...pull.head, sha: head } };
  assert.deepEqual(await act(repair), expected);
  assert.equal(writes, 1);
});

test("another push after a lost merge response does not restart a merged job", async (t) => {
  let main = "original";
  let writes = 0;
  t.after(mockGitHub((path) => {
    if (path === "GET /pulls/8") return Response.json(pull);
    if (path === "GET ") return Response.json({ default_branch: "main" });
    if (path === "GET /git/ref/heads/main") return Response.json({ object: { sha: main } });
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "approved" } });
    if (path === "PATCH /git/refs/heads/main") {
      writes++;
      main = "later";
      throw new Error("connection lost");
    }
    if (path === "GET /compare/approved...later") return Response.json({ merge_base_commit: { sha: "approved" } });
    if (path === "GET /compare/approved...unrelated") return Response.json({ merge_base_commit: { sha: "original" } });
    throw new Error(path);
  }));
  assert.equal((await act(merge)).kind, "merged");
  assert.equal((await act(merge)).kind, "merged");
  main = "unrelated";
  assert.deepEqual(await act(merge), { kind: "base", base: { branch: "main", sha: main } });
  assert.equal(writes, 1);
});

test("an issue in another repo is created once, by the App, with a token for only that repo's issues", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const issue: JobAction = { kind: "issue", to: "acme/docs", marker: "job:3", title: "Facts\n", text: "Ask @alice about #4.", issue: 1, pull: 8, since: Date.parse("2026-01-01T12:00:00Z") };
  const marker = "<!-- factory-job:job:3 -->";
  const issues: object[] = [
    // Anyone can copy the marker.
    { number: 1, html_url: "forged", body: marker, user: { login: "mallory", type: "User" } },
    { number: 2, html_url: "other", body: `Quoted ${marker}`, user: { login: "hub[bot]", type: "Bot" } },
  ];
  const calls: string[] = [];
  let status = 0;
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    const { pathname, searchParams } = new URL(request.url);
    const text = await request.text();
    const body = text && JSON.parse(text);
    calls.push(`${request.method} ${pathname}`);
    switch (`${request.method} ${pathname}`) {
      case "GET /repos/acme/docs/installation": return Response.json({ id: 1 });
      case "POST /app/installations/1/access_tokens":
        assert.deepEqual(body, { repositories: ["docs"], permissions: { issues: "write" } });
        return Response.json({ token: "token" });
      case "GET /app": return Response.json({ slug: "hub" });
      case "GET /repos/acme/docs/issues":
        assert.deepEqual([searchParams.get("state"), searchParams.get("creator"), searchParams.get("since")], ["all", "hub[bot]", "2026-01-01T11:00:00.000Z"]);
        return Response.json(issues);
      case "POST /repos/acme/docs/issues":
        if (status) return new Response("", { status });
        assert.deepEqual(Object.keys(body), ["title", "body"]);
        assert.equal(body.title, "Facts");
        assert.ok(body.body.startsWith(`${marker}\nFrom https://github.com/acme/api/pull/8, which a job made for https://github.com/acme/api/issues/1.\n`));
        assert.ok(body.body.endsWith("\n\nAsk @&#8203;alice about #&#8203;4."));
        issues.push({ number: 3, html_url: "created", body: body.body, user: { login: "hub[bot]", type: "Bot" } });
        throw new Error("connection lost");
      default: throw new Error(`${request.method} ${pathname}`);
    }
  }) as typeof fetch;
  await assert.rejects(act(issue), /connection lost/);
  assert.deepEqual(await act(issue), { kind: "created", issue: { number: 3, url: "created" } });
  assert.equal(calls.filter((call) => call === "POST /repos/acme/docs/issues").length, 1);
  issues.pop();
  status = 410;
  assert.deepEqual(await act(issue), { kind: "blocked", reason: "The repository acme/docs has issues turned off." });
  status = 500;
  await assert.rejects(act(issue), /status 500/);
});

test("a repo without the App gives a reason that says how to fix it", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = (async (input) => new URL(String(input)).pathname === "/app" ? Response.json({ slug: "hub", permissions: {} }) : new Response("", { status: 404 })) as typeof fetch;
  assert.deepEqual(await act({ kind: "issue", to: "acme/docs", marker: "m", title: "t", text: "x", issue: 1, since: 0 }), {
    kind: "blocked", reason: "The GitHub App hub isn't installed on acme/docs. https://github.com/apps/hub/installations/new",
  });
});

test("a later reset updates the existing wait comment once", async (t) => {
  const marker = "<!-- factory-job:wait -->";
  const ours = { id: 123, performed_via_github_app: { id: 7 }, body: marker + "\nold reset" };
  let edits = 0;
  t.after(mockGitHub((path, body) => {
    if (path === "GET /issues/1/comments") return Response.json([{ ...ours, id: 2, performed_via_github_app: null }, ours]);
    assert.equal(path, "PATCH /issues/comments/123");
    edits++;
    ours.body = body.body;
    return Response.json(ours);
  }));
  const notice = { kind: "notice", issue: 1, marker: "wait", text: "new reset", update: true } as const;
  await act(notice);
  await act(notice);
  assert.equal(edits, 1);
  assert.equal(ours.body, marker + "\nnew reset");
});

const update = { kind: "update", branch, base: { branch: "main", sha: "newer" }, candidate: merge.candidate } as const;
const merged = { sha: "merge", parents: [{ sha: "approved" }, { sha: "newer" }] };

test("an update merges the new base into exactly the pull request's commit", async (t) => {
  let answer = () => Response.json(merged, { status: 201 });
  t.after(mockGitHub((path, body) => {
    if (path === "GET /pulls/8") return Response.json(pull);
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "approved" } });
    if (path === "POST /merges") {
      assert.deepEqual([body.base, body.head], [branch, "newer"]);
      return answer();
    }
    throw new Error(path);
  }));
  assert.deepEqual(await act(update), { kind: "published", candidate: { head: "merge", pull: 8, base: "newer" } });
  answer = () => Response.json({}, { status: 409 });
  assert.deepEqual(await act(update), { kind: "conflict" });
  // Someone pushed to the branch just before GitHub merged.
  answer = () => Response.json({ ...merged, parents: [{ sha: "substituted" }, { sha: "newer" }] }, { status: 201 });
  assert.equal((await act(update)).kind, "blocked");
});

test("a lost response of an update is reconciled only with a merge that GitHub signed for the App", async (t) => {
  const own = { ...merged, author: { login: "factory[bot]" }, commit: { verification: { verified: true } } };
  let commit: unknown = own;
  t.after(mockGitHub((path) => {
    if (path === "GET /pulls/8") return Response.json({ ...pull, head: { ...pull.head, sha: "merge" } });
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "merge" } });
    if (path === "GET /commits/merge") return Response.json(commit);
    // The mock cuts the repo's path off, and this path is shorter.
    if (path === "GET ") return Response.json({ slug: "factory" });
    throw new Error(path);
  }));
  assert.equal((await act(update)).kind, "published");
  for (const other of [
    { ...own, author: { login: "alice" } },
    { ...own, commit: { verification: { verified: false } } },
    { ...own, parents: [{ sha: "approved" }] },
    { ...own, parents: [{ sha: "approved" }, { sha: "elsewhere" }] },
  ]) {
    commit = other;
    assert.equal((await act(update)).kind, "blocked");
  }
});

test("checks that can't start because of a conflict say so", async (t) => {
  let mergeable: boolean | null = false;
  t.after(mockGitHub((path) => {
    if (path === "GET /commits/approved/check-runs") return Response.json({ check_runs: [], total_count: 0 });
    if (path === "GET /pulls/8") return Response.json({ ...pull, mergeable });
    throw new Error(path);
  }));
  const checks: JobAction = { kind: "checks", head: "approved", names: ["CI"], pull: 8 };
  assert.deepEqual(await act(checks), { kind: "checks", pending: ["CI"], failed: [], conflict: true });
  mergeable = null;
  assert.deepEqual(await act(checks), { kind: "checks", pending: ["CI"], failed: [] });
});

test("a stopped job's pull request is closed, unless it was merged or someone changed it", async (t) => {
  let found = pull as any;
  let shared = "original";
  const closed: unknown[] = [];
  t.after(mockGitHub((path, body) => {
    if (path === "GET /pulls/8") return Response.json(found);
    if (path === "GET /compare/main...approved") return Response.json({ merge_base_commit: { sha: shared } });
    if (path === "PATCH /pulls/8") {
      closed.push(body);
      return Response.json({});
    }
    throw new Error(path);
  }));
  const close: JobAction = { kind: "close", branch, candidate: { head: "approved", pull: 8, base: "original" } };
  assert.deepEqual(await act(close), { kind: "closed" });
  assert.deepEqual(closed, [{ state: "closed" }]);
  for (const other of [
    { ...pull, state: "closed" },
    { ...pull, head: { ...pull.head, sha: "from-a-person" } },
    { ...pull, head: { ...pull.head, ref: "other" } },
  ]) {
    found = other;
    assert.deepEqual(await act(close), { kind: "notified" });
  }
  // The commit is on the default branch, and GitHub doesn't show the merge yet.
  found = pull;
  shared = "approved";
  assert.deepEqual(await act(close), { kind: "notified" });
  assert.equal(closed.length, 1);
});

test("an update of a branch that already has the base changes nothing", async (t) => {
  t.after(mockGitHub((path) => {
    if (path === "GET /pulls/8") return Response.json(pull);
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "approved" } });
    if (path === "POST /merges") return new Response(null, { status: 204 });
    throw new Error(path);
  }));
  assert.deepEqual(await act(update), { kind: "published", candidate: { head: "approved", pull: 8, base: "newer" } });
});

test("a lost response of an update is reconciled while GitHub still shows the old head", async (t) => {
  t.after(mockGitHub((path) => {
    if (path === "GET /pulls/8") return Response.json(pull);
    if (path === "GET /git/ref/heads/factory/job-1") return Response.json({ object: { sha: "merge" } });
    if (path === "GET /commits/merge") return Response.json({ ...merged, author: { login: "factory[bot]" }, commit: { verification: { verified: true } } });
    if (path === "GET ") return Response.json({ slug: "factory" });
    throw new Error(path);
  }));
  assert.equal((await act(update)).kind, "published");
});

test("checks of a pull request that someone closed don't wait", async (t) => {
  t.after(mockGitHub((path) => {
    if (path === "GET /commits/approved/check-runs") return Response.json({ check_runs: [], total_count: 0 });
    if (path === "GET /pulls/8") return Response.json({ ...pull, state: "closed", mergeable: null });
    throw new Error(path);
  }));
  assert.deepEqual(await act({ kind: "checks", head: "approved", names: ["CI"], pull: 8 }), { kind: "blocked", reason: "#8 was closed." });
});
