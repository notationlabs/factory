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
