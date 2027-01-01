import assert from "node:assert/strict";
import { test } from "node:test";
import type { Run } from "@notation/factory/router";
import { allowsState, CAPACITY_WAIT_MS, handoffRun, imageFailure, instanceName, isCapacityError, mustWait, type StateRecords, WaitingForImage, within } from "./outpost-api.ts";

const conversation = { id: "acme/api#42" };

test("runs in a branch worktree go to that worktree's container", () => {
  assert.equal(instanceName({ conversation, worktree: { branch: "issue-42" } }), "worktree:issue-42");
  assert.equal(
    instanceName({ conversation: { id: "acme/api#200" }, worktree: { branch: "issue-42", base: "main" } }),
    "worktree:issue-42",
  );
});

test("runs in a scratch worktree go to their conversation's container", () => {
  assert.equal(instanceName({ conversation }), "scratch:acme/api#42");
});

test("Cloudflare's errors for no free instance are capacity errors, and others aren't", () => {
  assert.ok(isCapacityError(new Error("There is no Container instance that can be provided to this Durable Object")));
  assert.ok(isCapacityError(new Error("You are requesting too many containers per second")));
  assert.ok(isCapacityError(new Error("Maximum number of running container instances exceeded. Try again later, or try configuring a higher value for max_instances")));
  assert.ok(!isCapacityError(new Error("The runner refused the run with status 500: boom")));
});

test("a handoff that hangs fails once its deadline passes, and one that answers in time resolves", async () => {
  await assert.rejects(within(new Promise(() => {}), 10, "The runner didn't answer."), /The runner didn't answer\./);
  assert.equal(await within(Promise.resolve(202), 10, "late"), 202);
});

test("a run waits through a rollout and reaches the new image once", async () => {
  const run = { agent: { id: "bot", runtime: "codex" } };
  const signal = new AbortController().signal;
  const posts: unknown[] = [];
  let runtimes: string[] | undefined;
  const request = async (url: string, init: RequestInit) => {
    if (url === "http://runner/status") return Response.json({ active: 0, leases: 0, runtimes });
    assert.equal(url, "http://runner/runs");
    assert.equal(init.method, "POST");
    posts.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 202 });
  };
  await assert.rejects(handoffRun(run, request, signal), WaitingForImage);
  runtimes = ["claude", "droid"];
  await assert.rejects(handoffRun(run, request, signal), WaitingForImage);
  assert.deepEqual(posts, []);
  runtimes = ["codex", "droid"];
  await handoffRun(run, request, signal);
  assert.deepEqual(posts, [run]);
});

test("a run waits for its image until the build fails or the time is up", () => {
  assert.equal(imageFailure("dev", "codex", 0, null), undefined);
  const failed = imageFailure("dev", "codex", 0, { outcome: "failure", url: "https://dash.test/build" });
  assert.match(failed!, /build of container `dev` failed.*doesn't include `codex`.*https:\/\/dash\.test\/build/);
  assert.match(imageFailure("dev", "codex", 0, { outcome: "cancelled" })!, /was cancelled/);
  assert.match(imageFailure("dev", "codex", CAPACITY_WAIT_MS, null)!, /within 30 minutes/);
});

test("a lost handoff response isn't mistaken for a pending rollout", async () => {
  const request = async (url: string) => {
    if (url.endsWith("/status")) return Response.json({ runtimes: ["droid"] });
    throw new Error("connection lost");
  };
  await assert.rejects(handoffRun({ agent: { id: "bot", runtime: "droid" } }, request, new AbortController().signal), /connection lost/);
});

test("only the job instance can write its archives and only its successor can read the checkpoint", () => {
  const namespace = { idFromName: (name: string) => `id-${name}` };
  for (const file of ["session.json", "session.tar.gz", "commits.bundle"]) {
    const key = `jobs/abc/${file}`;
    assert.ok(allowsState(key, "PUT", "id-job:abc", namespace));
    assert.ok(!allowsState(key, "PUT", "id-job:def", namespace));
    assert.ok(!allowsState(key, "GET", "id-job:abc", namespace));
    assert.ok(!allowsState(key, "GET", "id-scratch:abc", namespace));
  }
  for (const file of ["checkout.bundle", "session.tar.gz"]) {
    const key = `jobs/abc/${file}`;
    assert.ok(allowsState(key, "GET", "id-job:def", namespace, { previous: "abc" }));
    assert.ok(!allowsState(key, "GET", "id-job:def", namespace, { previous: "other" }));
    assert.ok(!allowsState(key, "PUT", "id-job:def", namespace, { previous: "abc" }));
    assert.ok(!allowsState(key, "GET", "id-job:def", namespace));
  }
  assert.ok(!allowsState("jobs/abc/commits.bundle", "GET", "id-job:def", namespace, { previous: "abc" }));
});

/** The methods with which the instance `instance` may use `key`. */
const stateMethods = (key: string, instance: string, records?: StateRecords) =>
  ["GET", "PUT"].filter((method) => allowsState(key, method, `id-${instance}`, { idFromName: (name) => `id-${name}` }, records));
const both = ["GET", "PUT"];
const taken = (conversation: string, agent?: string) => ({ conversation, ...(agent && { agent }), at: 0 });

test("only the instance of a branch can use the branch's saved worktree", () => {
  for (const file of ["bundle", "tmp.tar.gz"]) {
    const key = `worktrees/feature%2Flogin.${file}`;
    assert.deepEqual(stateMethods(key, "worktree:feature/login"), both);
    for (const instance of ["worktree:feature", "worktree:main", "scratch:github:acme/api#41", "job:abc"]) {
      assert.deepEqual(stateMethods(key, instance), [], instance);
    }
  }
  assert.deepEqual(stateMethods("worktrees/v1.tmp.tar.gz.bundle", "worktree:v1.tmp.tar.gz"), both);
  assert.deepEqual(stateMethods("worktrees/main.other", "worktree:main"), []);
});

test("only the instance of a conversation can use the conversation's saved scratch worktree", () => {
  const conversation = "github:acme/api#41";
  for (const file of ["bundle", "tmp.tar.gz"]) {
    const key = `scratch/github-acme-api-41.${file}`;
    assert.deepEqual(stateMethods(key, `scratch:${conversation}`, { runs: { r1: taken(conversation, "coder") } }), both);
    // A connection to an instance that has no record of a run.
    assert.deepEqual(stateMethods(key, `scratch:${conversation}`, { name: `scratch:${conversation}` }), both);
    // The conversation also has a run in a branch's worktree.
    assert.deepEqual(stateMethods(key, "worktree:main", { name: "worktree:main", runs: { r1: taken(conversation, "coder") } }), []);
    assert.deepEqual(stateMethods(key, "scratch:github:acme/api#42", { runs: { r1: taken("github:acme/api#42", "coder") } }), []);
    assert.deepEqual(stateMethods(key, "job:abc"), []);
  }
});

test("an instance can use the saved sessions of the conversations and agents that it took runs for", () => {
  const runs = { r1: taken("github:acme/api#41", "coder"), "lease:l1": taken("github:acme/api#42", "Reviewer") };
  for (const file of ["json", "tar.gz"]) {
    for (const instance of ["worktree:main", "scratch:github:acme/api#41"]) {
      assert.deepEqual(stateMethods(`sessions/github-acme-api-41/coder.${file}`, instance, { runs }), both);
      assert.deepEqual(stateMethods(`sessions/github-acme-api-42/reviewer.${file}`, instance, { runs }), both);
      assert.deepEqual(stateMethods(`sessions/github-acme-api-41/reviewer.${file}`, instance, { runs }), []);
      assert.deepEqual(stateMethods(`sessions/github-acme-api-4/coder.${file}`, instance, { runs }), []);
    }
    assert.deepEqual(stateMethods(`sessions/github-acme-api-41/coder.${file}`, "job:abc"), []);
  }
});

test("a run that started before an upgrade can still use the sessions of its conversation, and its worktree", () => {
  const runs = { r1: taken("github:acme/api#41") };
  const instance = "scratch:github:acme/api#41";
  assert.deepEqual(stateMethods("sessions/github-acme-api-41/coder.json", instance, { runs }), both);
  assert.deepEqual(stateMethods("scratch/github-acme-api-41.bundle", instance, { runs }), both);
  assert.deepEqual(stateMethods("sessions/github-acme-api-410/coder.json", instance, { runs }), []);
});

test("no instance can use a key of another kind", () => {
  assert.deepEqual(stateMethods("other/file", "worktree:main", { runs: { r1: taken("github:acme/api#41", "coder") } }), []);
});

test("the Worker takes a job's run in today's form, and has an older queue wait until the hub's upgrade reaches it", () => {
  const run = (job?: object) => ({ agent: { id: "bot", runtime: "claude" }, job }) as Run;
  assert.equal(mustWait(run(), ["claude"]), false);
  assert.equal(mustWait(run({ name: "build" }), ["claude"]), false);
  assert.equal(mustWait(run({ name: "build" }), ["codex"]), true);
  assert.equal(mustWait(run({ node: { id: "build" } }), ["claude"]), true);
});

test("a job's command runs in a container without runtimes", async () => {
  const run = { agent: { id: "exec", runtime: "" }, job: { name: "exec" } } as Run;
  assert.equal(mustWait(run, []), false);
  const urls: string[] = [];
  await handoffRun(run, async (url) => (urls.push(url), url.endsWith("/status") ? Response.json({ runtimes: [] }) : new Response(null, { status: 202 })), new AbortController().signal);
  assert.deepEqual(urls, ["http://runner/status", "http://runner/runs"]);
});
