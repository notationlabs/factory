import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobEntry, JobNode } from "../contracts/outpost.ts";
import type { RouterStore } from "./handle.ts";
import { advanceJob, signalJob, startJob, type JobAction, type JobResponse, type JobWatch } from "./jobs.ts";
import { LOST_AFTER_MS, type Run, type RunReport } from "./run.ts";

const node = (id: string, needs: string[] = []): JobNode => ({ id, needs, agent: id, secrets: [] });
const nodes = [node("build"), node("review", ["build"]), { ...node("test", ["build"]), check: "run" }, node("sign", ["review", "test"])];
const workflow: JobEntry = {
  channel: "issues", event: "issues", match: { labels: ["new"], from: {}, actions: ["opened"] },
  nodes, container: "dev", requiredChecks: ["integration-tests"],
};
const approved = { verdict: "approved", summary: "ok" } as const;
const built = { commit: "base", job: approved, files: [{ path: "README", mode: "100644", content: "first" }] } satisfies RunReport;
const passed = { commit: "head", job: { ...approved, tests: [{ name: "live", status: "passed" }] } } satisfies RunReport;

const fixture = () => {
  const request = {
    repo: "acme/api", connection: "github/gh", origin: "https://router", issue: { number: 1, title: "test", body: "" },
    name: "resource", workflow: structuredClone(workflow), delivery: "event", action: "opened",
    agents: Object.fromEntries(nodes.map(({ agent }) => [agent, { runtime: "a" }])),
    container: { files: {} },
  };
  const job = startJob(request);
  const watches = new Map<string, JobWatch>();
  const calls: Run[] = [];
  const actions: JobAction[] = [];
  const answers: Partial<Record<JobAction["kind"], JobResponse>> = {
    base: { kind: "base", base: { branch: "main", sha: "base" } },
    publish: { kind: "published", candidate: { head: "head", pull: 2, base: "base" } },
    checks: { kind: "checks", pending: [], failed: [] },
    merge: { kind: "merged" },
    notice: { kind: "notified" },
  };
  const store = {
    config: {
      connections: { "github/gh": { channel: "gh" } },
      codeHost: { provider: "github", connection: "gh", allow: [{ owner: "acme" }] },
    },
    channel: () => ({
      token: async (_repo: string, permissions: unknown) => {
        assert.deepEqual(permissions, { contents: "read" });
        return "clone";
      },
      job: async (_repo: string, action: JobAction) => {
        actions.push(action);
        return answers[action.kind];
      },
    }),
    rootKey: async () => "root",
    outpost: async () => ({
      jobs: { resource: workflow },
      containers: { dev: { policies: ["write"], runtimes: ["a", "b"], files: {} } },
      agents: Object.fromEntries(nodes.map(({ agent }) => [agent, { runtime: "a" }])),
    }),
    deployer: {
      run: async (run: Run) => {
        calls.push(structuredClone(run));
        return "queued";
      },
    },
  } as unknown as RouterStore;
  const tick = async (now = 100) => {
    const wake = await advanceJob(job, watches, store, now);
    for (const attempt of Object.values(job.attempts)) {
      if (!watches.has(attempt.id)) watches.set(attempt.id, { at: now });
    }
    return wake;
  };
  const finish = (name: string, report: RunReport) => {
    const watch = watches.get(job.attempts[name].id)!;
    assert.ok(signalJob(watch, { kind: "claim" }, 100));
    assert.ok(signalJob(watch, { kind: "finish", text: "", report: structuredClone(report) }, 100));
  };
  const review = async () => {
    await tick();
    await tick();
    await tick();
    finish("build", built);
    await tick();
    await tick();
    await tick();
    await tick();
  };
  return { job, store, tick, review, finish, answers, actions, calls, watches };
};

test("the hub checkpoints attempts before dispatch and runs independent checks together", async () => {
  const { job, tick, review, finish, calls, actions } = fixture();
  await review();
  assert.deepEqual(calls.map((r) => r.job?.node.id), ["build", "review", "test"]);
  assert.deepEqual(calls[1].runtimes, ["a"]);
  assert.deepEqual(calls[1].tokens, []);
  assert.equal(calls[1].job?.candidate?.head, "head");
  finish("review", { commit: "head", job: approved });
  await tick();
  assert.deepEqual(Object.keys(job.attempts), ["test"]);
  finish("test", passed);
  await tick();
  assert.equal(calls.length, 3);
  const id = job.attempts.sign.id;
  await tick();
  assert.equal(calls[3].id, id);
  assert.deepEqual(calls[3].job?.passedChecks, ["integration-tests"]);
  assert.deepEqual(calls[3].job?.results.test.tests, passed.job.tests);
  finish("sign", { commit: "head", job: approved });
  await tick();
  assert.equal(await tick(), "done");
  assert.deepEqual(actions.map((a) => a.kind), ["base", "publish", "checks", "checks", "merge", "notice", "notice"]);
  const notices = actions.filter((a) => a.kind === "notice");
  assert.deepEqual(notices.map((a) => [a.issue, a.pullRequest]), [[2, true], [1, undefined]]);
});

test("failed or skipped tests veto approval and the builder receives the findings on the existing PR", async () => {
  for (const status of ["skipped", "failed"] as const) {
    const { job, tick, review, finish, calls } = fixture();
    await review();
    finish("test", { commit: "head", job: { ...approved, tests: [{ name: "live", status }] } });
    await tick();
    assert.deepEqual(Object.keys(job.attempts), ["review"]);
    finish("review", { commit: "head", job: { verdict: "fix", summary: "missing docs" } });
    await tick();
    await tick();
    await tick();
    const repair = calls.at(-1)!.job!;
    assert.equal(repair.node.id, "build");
    assert.equal(repair.candidate?.pull, 2);
    assert.match(repair.findings!, /missing docs/);
    assert.ok(repair.findings!.includes(`live ${status}`));
    assert.deepEqual(repair.results, {});
  }
});

test("missing CI times out, and a failed check requests repairs before sign-off", async () => {
  for (const pending of [true, false]) {
    const { job, tick, review, finish, answers } = fixture();
    await review();
    answers.checks = { kind: "checks", pending: pending ? ["ci"] : [], failed: pending ? [] : ["ci"] };
    finish("review", { commit: "head", job: approved });
    finish("test", passed);
    await tick();
    assert.equal(job.attempts.sign, undefined);
    if (pending) {
      await tick(100 + 7200_000);
      assert.match(job.outcome!, /Timed out waiting for ci/);
    } else {
      assert.match(job.findings!, /Fix ci/);
    }
  }
});

test("a moved base invalidates every approval and requires the builder to integrate it", async () => {
  const { tick, review, finish, answers, job, calls } = fixture();
  await review();
  finish("review", { commit: "head", job: approved });
  finish("test", passed);
  await tick();
  await tick();
  answers.merge = { kind: "base", base: { branch: "main", sha: "new" } };
  finish("sign", { commit: "head", job: approved });
  await tick();
  assert.deepEqual(job.results, {});
  await tick();
  await tick();
  assert.equal(calls.at(-1)?.job?.base.sha, "new");
  assert.equal(calls.at(-1)?.job?.node.id, "build");
});

test("stale revisions, blocked reviews and missing evidence stop on the issue", async () => {
  for (const report of [
    { commit: "old", job: approved }, { commit: "head", job: { verdict: "blocked", summary: "missing permission" } },
    { commit: "head", job: approved },
  ] satisfies RunReport[]) {
    const { job, tick, review, finish, actions } = fixture();
    await review();
    finish("test", report);
    await tick();
    assert.match(job.outcome!, /stopped/);
    assert.equal(await tick(), "done");
    assert.deepEqual(actions.map((a) => a.kind), ["base", "publish", "notice", "notice"]);
  }
});

test("a lost attempt is replaced without replaying successful siblings", async () => {
  const { job, tick, review, finish, calls } = fixture();
  await review();
  const previous = job.attempts.test.id;
  finish("review", { commit: "head", job: approved });
  await tick(100 + LOST_AFTER_MS);
  assert.notEqual(job.attempts.test.id, previous);
  await tick(101 + LOST_AFTER_MS);
  assert.deepEqual(calls.map((r) => r.job?.node.id), ["build", "review", "test", "test"]);
  for (let i = 2; i <= 4; i++) {
    const timeout = job.attempts.test.since + LOST_AFTER_MS;
    await tick(timeout);
    if (!job.outcome) await tick(timeout + 1);
  }
  assert.equal(calls.filter((run) => run.job?.node.id === "test").length, 4);
  assert.match(job.outcome!, /exhausted/);
});

test("duplicate handoffs and late failures cannot replace a runner's result", () => {
  const watch: JobWatch = { at: 0 };
  const finished = { kind: "finish", report: passed, text: "" } as const;
  assert.equal(signalJob(watch, finished, 1), false);
  assert.ok(signalJob(watch, { kind: "claim" }, 1));
  assert.equal(signalJob(watch, { kind: "claim" }, 2), false);
  assert.equal(signalJob(watch, { kind: "finish", text: "handoff failed" }, 2), false);
  assert.ok(signalJob(watch, finished, 3));
  assert.equal(signalJob(watch, { kind: "lost" }, 4), false);
  assert.equal(signalJob(watch, { kind: "claim" }, 5), false);
  assert.equal(watch.end, finished);
});

test("a build longer than the heartbeat deadline keeps the same pending attempt", async () => {
  const { job, store, tick, calls } = fixture();
  await tick();
  await tick();
  const id = job.attempts.build.id;
  const send = store.deployer!.run;
  store.deployer!.run = async () => "building";
  await tick();
  const ready = 100 + 10 * LOST_AFTER_MS;
  store.deployer!.run = send;
  assert.equal(await tick(ready), ready + LOST_AFTER_MS);
  assert.equal(calls[0].id, id);
  await tick(ready + 1);
  assert.equal(job.attempts.build.id, id);
  assert.equal(calls.length, 1);
});

test("long summaries remain useful for review, repair and sign-off", async () => {
  const { review, finish, tick, job } = fixture();
  await review();
  const summary = "Detailed finding. ".repeat(300);
  finish("review", { commit: "head", job: { ...approved, summary } });
  finish("test", { ...passed, job: { ...passed.job, summary: summary.repeat(4) } });
  await tick();
  assert.equal(job.results.review.summary, summary);
  assert.equal(job.results.test.summary.length, 16_000);
  assert.match(job.results.test.summary, /truncated/);
  assert.ok(job.attempts.sign);
});

test("a queued job keeps the original graph and agent settings across redeploys", async () => {
  const { store, job, review, calls } = fixture();
  const deployed = (await store.outpost(job.repo))!;
  deployed.jobs = { resource: { ...workflow, nodes: nodes.slice(0, 2), requiredChecks: [] } };
  deployed.agents = {};
  store.outpost = async () => deployed;
  await review();
  assert.deepEqual(calls.map((run) => run.job?.node.id), ["build", "review", "test"]);
  assert.equal(calls[1].agent.runtime, "a");
  assert.equal(job.outcome, undefined);
});

test("removing a job or revoking its secrets stops further dispatch", async () => {
  for (const removed of [true, false]) {
    const { store, job, tick, calls } = fixture();
    const deployed = (await store.outpost(job.repo))!;
    if (removed) delete deployed.jobs;
    else job.workflow.nodes[0].secrets = ["REVOKED"];
    store.outpost = async () => deployed;
    await tick();
    assert.match(job.outcome!, /no longer/);
    assert.equal(calls.length, 0);
  }
});

test("base updates have their own budget, including when conflicts prevent CI", async () => {
  const { job, review, finish, tick, answers } = fixture();
  await review();
  answers.checks = { kind: "checks", pending: ["ci"], failed: [] };
  for (let i = 1; i <= 11; i++) {
    const head = job.candidate!.head;
    finish("review", { commit: head, job: approved });
    finish("test", { ...passed, commit: head });
    answers.base = { kind: "base", base: { branch: "main", sha: `base-${i}` } };
    await tick();
    assert.equal(job.repairs, 0);
    if (i > 10) break;
    assert.equal(job.outcome, undefined);
    assert.deepEqual(job.results, {});
    assert.equal(job.base?.sha, `base-${i}`);
    await tick();
    await tick();
    finish("build", { ...built, commit: head });
    answers.publish = { kind: "published", candidate: { head: `head-${i}`, pull: 2, base: `base-${i}` } };
    await tick();
    await tick();
    await tick();
    await tick();
  }
  assert.match(job.outcome!, /default branch kept moving/);
});

test("a lost review comment can be retried without replaying the round", async () => {
  const { job, review, finish, tick, answers, actions } = fixture();
  await review();
  finish("review", { commit: "head", job: { verdict: "fix", summary: "Missing docs" } });
  finish("test", passed);
  await tick();
  answers.notice = { kind: "blocked", reason: "offline" };
  await assert.rejects(tick(), /could not post/);
  const notice = actions.at(-1)!;
  assert.ok(notice.kind === "notice");
  assert.equal(notice.issue, 2);
  assert.equal(notice.pullRequest, true);
  assert.match(notice.text, /Missing docs/);
  assert.match(notice.text, /passed — live/);
  answers.notice = { kind: "notified" };
  await tick();
  assert.deepEqual(actions.at(-1), notice);
  assert.equal(job.repairs, 1);
  assert.ok(job.attempts.build);
});

test("a long test report spans comments and keeps the last result", async () => {
  const { review, finish, tick, actions } = fixture();
  await review();
  finish("review", { commit: "head", job: approved });
  const tests = [{ name: "🍎".repeat(30_000), status: "passed" }, { name: "last test", status: "passed" }] as const;
  finish("test", { commit: "head", job: { ...approved, tests: [...tests] } });
  await tick();
  await tick();
  finish("sign", { commit: "head", job: approved });
  await tick();
  await tick();
  const comments = actions.filter((a) => a.kind === "notice").filter((a) => a.issue === 2);
  assert.ok(comments.length > 1);
  assert.equal(new Set(comments.map((a) => a.marker)).size, comments.length);
  assert.ok(comments.every((a) => a.text.length <= 60_000 && Buffer.from(a.text).toString() === a.text));
  assert.match(comments.at(-1)!.text, /last test/);
});
