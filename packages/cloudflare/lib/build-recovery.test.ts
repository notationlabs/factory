import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { signBuildReport } from "@notation/factory/router";
import { localOutpost, repo, source, target } from "../workers/test/outpost.ts";

async function failedBuild(t: TestContext, outcome: "fail" | "terminated" = "fail") {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  outpost.cloudflare.builds[0]!.build_outcome = outcome;
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await outpost.poller.alarm();
  return { outpost, build, advance: (ms: number) => { now += ms; } };
}

test("BuildWatch waits two minutes before retrying a terminated build", async (t) => {
  const { outpost, build, advance } = await failedBuild(t, "terminated");
  assert.equal(outpost.watch(build.commit)?.retryAt, Date.now() + 120_000);

  advance(119_999);
  await outpost.poller.alarm();
  assert.equal(outpost.starts, 1);

  advance(1);
  await outpost.poller.alarm();
  assert.equal(outpost.starts, 2);
});

test("a lost retry response recovers the build UUID without a third start", async (t) => {
  const { outpost, build, advance } = await failedBuild(t, "terminated");
  advance(120_000);
  outpost.cloudflare.interrupt = "after start";
  await outpost.poller.alarm();
  assert.equal(outpost.cloudflare.builds.length, 2);

  await outpost.poller.alarm();
  assert.equal(outpost.watch(build.commit)?.build, "build-1");
  assert.equal(outpost.watch(build.commit)?.retried, true);

  outpost.cloudflare.builds[1]!.build_outcome = "fail";
  await outpost.poller.alarm();
  assert.equal(outpost.starts, 2);
  assert.equal(outpost.watch(build.commit), undefined);
  assert.equal(await outpost.journal.current(build), false);
  assert.deepEqual(outpost.reports.map(({ report }) => report.state), ["in_progress", "in_progress", "failure"]);
  for (const { report, signature } of outpost.reports) {
    assert.equal(report.ref, "ref");
    assert.equal(report.repo, repo);
    assert.equal(signature, await signBuildReport("test-root-key", report));
  }
});

test("a newer push during the retry delay prevents a retry and keeps its hash", async (t) => {
  const { outpost, build: first, advance } = await failedBuild(t);
  const second = (await outpost.deploy([await source("dev", "changed")])).started[0]!;
  advance(120_000);
  await outpost.poller.alarm();
  assert.equal(outpost.cloudflare.builds.length, 1);
  assert.equal(await outpost.journal.current(first), false);
  assert.equal(await outpost.journal.current(second), true);
  assert.equal(outpost.reports.at(-1)!.report.state, "failure");
  outpost.cloudflare.builds.push({
    build_uuid: "auto", status: "stopped", build_outcome: "success", created_on: new Date().toISOString(),
    build_trigger_metadata: { commit_hash: second.commit },
  });
  await outpost.poller.alarm();
  assert.equal(outpost.reports.at(-1)!.report.state, "success");
});

test("a delayed start with no response blocks both cleanup and a new push", async (t) => {
  const { outpost, build, advance } = await failedBuild(t);
  advance(120_000);
  outpost.cloudflare.interrupt = "before start";
  await outpost.poller.alarm();
  await assert.rejects(outpost.destroy(), /retry/);
  await assert.rejects(outpost.deploy([await source("dev", "fix")]), /retry/);
  assert.equal(outpost.cloudflare.head, build.commit);
  assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
  await assert.rejects(outpost.repair("retry-not-started"), /Cannot rule out a retry/);
  advance(300_001);
  await outpost.repair("retry-not-started");
  await outpost.poller.alarm();
  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.deepEqual((await outpost.destroy()).state, []);
});

test("an operator can resolve a lost retry response to a verified build without starting another", async (t) => {
  const { outpost, build: first, advance } = await failedBuild(t, "fail");
  advance(120_000);
  outpost.cloudflare.interrupt = "after start";
  await outpost.poller.alarm();
  const retry = outpost.cloudflare.builds[1]!;
  outpost.cloudflare.builds.push({ ...retry, build_uuid: "another" });
  await outpost.poller.alarm();
  assert.ok(outpost.watch(first.commit)?.starting);
  retry.build_trigger_metadata = { commit_hash: "other" };
  await assert.rejects(outpost.repair("retry-started"), /unique Workers Build/);
  retry.build_trigger_metadata = { commit_hash: first.commit };
  await outpost.repair("retry-started");
  await assert.rejects(outpost.repair("retry-started"), /Cannot verify the interrupted retry/);
  assert.equal(outpost.watch(first.commit)?.build, "build-1");
  await outpost.poller.alarm();
  assert.equal(outpost.reports.at(-1)?.report.state, "success");
  assert.equal(outpost.watch(first.commit), undefined);
  assert.equal(outpost.starts, 2);
});

test("a rejected retry reports the original failure and unlocks a corrected deployment", async (t) => {
  const { outpost, build: first, advance } = await failedBuild(t, "terminated");
  advance(120_000);
  outpost.cloudflare.interrupt = "reject";
  await outpost.poller.alarm();
  await outpost.poller.alarm();
  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.equal(outpost.starts, 2);
  assert.notEqual((await outpost.deploy()).started[0]?.commit, first.commit);
});

test("a retry refuses a replacement application before starting any build", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  outpost.cloudflare.app = outpost.cloudflare.built = true;
  outpost.cloudflare.builds[0]!.build_outcome = "fail";
  await outpost.poller.alarm();
  assert.equal((await outpost.receipt())?.pins?.appId, "app");
  const now = Date.now() + 120_001;
  t.mock.method(Date, "now", () => now);
  outpost.cloudflare.appRecord.id = "other";
  await outpost.poller.alarm();
  assert.equal(outpost.starts, 1);
  assert.equal(outpost.cloudflare.builds.length, 1);
});

test("an unacknowledged build keeps its original ref when unchanged source arrives on a new commit", async (t) => {
  const outpost = await localOutpost(t);
  const [first] = (await outpost.deploy()).started;
  const again = () => outpost.run({ action: "deploy", repo, target, sources: [outpost.source], ref: "later" });
  assert.deepEqual((await again()).started, [first]);
  await outpost.journal.handle({ op: "reported", worker: first!.worker, commit: first!.commit });
  assert.deepEqual((await again()).started, []);
  assert.equal(outpost.pushes, 1);
});

test("success before the deployment reply prevents a stale queued acknowledgement", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  outpost.cloudflare.built = outpost.cloudflare.app = true;
  await outpost.poller.alarm();
  assert.equal(outpost.reports.at(-1)?.report.state, "success");
  assert.equal((await outpost.receipt())?.pins?.appId, "app");
  assert.deepEqual((await outpost.deploy()).started, []);
});

test("an operator can verify a first application when removal precedes the build report", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  outpost.cloudflare.built = outpost.cloudflare.app = true;
  await assert.rejects(outpost.destroy(), /record its application/);
  await outpost.repair("application");
  await assert.rejects(outpost.repair("application"), /Cannot confirm application/);
  assert.deepEqual((await outpost.destroy()).state, []);
});
