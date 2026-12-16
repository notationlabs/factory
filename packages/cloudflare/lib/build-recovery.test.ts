import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { signBuildReport } from "@notation/factory/router";
import { localOutpost, repo, source, target } from "../workers/test/outpost.ts";

async function failedBuild(t: TestContext) {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  await outpost.approve();
  outpost.cloudflare.builds[0]!.build_outcome = "terminated";
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await outpost.poller.alarm();
  return { outpost, build, advance: (ms: number) => { now += ms; } };
}

test("a terminated build gets one new commit of the same files after two minutes", async (t) => {
  const { outpost, build, advance } = await failedBuild(t);
  const files = outpost.cloudflare.files;
  advance(119_999);
  await outpost.poller.alarm();
  assert.equal(outpost.pushes, 1);

  advance(1);
  await outpost.poller.alarm();

  const retry = outpost.cloudflare.head!;
  assert.notEqual(retry, build.commit);
  assert.deepEqual(outpost.cloudflare.files, files);
  assert.equal(outpost.pushes, 2);
  assert.equal(outpost.starts, 1);
  assert.equal(outpost.watch(retry)?.retried, true);
  assert.equal(outpost.watch(build.commit), undefined);
  await outpost.approve(retry, "second");
  outpost.cloudflare.builds.push({ ...outpost.cloudflare.builds[0]!, build_uuid: "second", build_outcome: "fail" });
  await outpost.poller.alarm();
  advance(120_000);
  await outpost.poller.alarm();

  assert.equal(outpost.pushes, 2);
  assert.equal((await outpost.receipt())?.source?.hash, "");
  assert.deepEqual(outpost.reports.map(({ report }) => report.state), ["in_progress", "failure"]);
  for (const { report, signature } of outpost.reports) {
    assert.equal(report.ref, build.ref);
    assert.equal(report.repo, repo);
    assert.equal(signature, await signBuildReport("test-root-key", report));
  }
});

for (const point of ["before push", "after push", "before watch", "after watch"]) {
  test(`a retry interrupted ${point} never pushes a third commit`, async (t) => {
    const { outpost, advance } = await failedBuild(t);
    advance(120_000);
    outpost.cloudflare.interrupt = point;
    await outpost.poller.alarm();
    advance(30_000);
    await outpost.open().alarm();

    assert.equal(outpost.pushes, 2);
    assert.equal(outpost.watch(outpost.cloudflare.head!)?.retried, true);
    assert.equal((await outpost.receipt())?.state, "ready");
  });
}

test("a new source during the delay cancels the old retry", async (t) => {
  const { outpost } = await failedBuild(t);
  const { started: [next] } = await outpost.run({ action: "deploy", target, repo, ref: "next", sources: [await source("dev", "changed")] });
  const retry = t.mock.method(outpost.poller, "retry");

  await outpost.fire();

  assert.equal(outpost.pushes, 2);
  assert.equal(retry.mock.callCount(), 0);
  assert.equal(outpost.cloudflare.head, next.commit);
  assert.equal(await outpost.journal.current(next), true);
  const { report } = outpost.reports.find(({ report }) => report.ref === "ref" && report.superseded)!;
  assert.equal(report.state, "cancelled");
  assert.equal(report.ref, "ref");
  assert.equal(report.superseded, true);
  assert.match(report.summary!, /superseded/);
});

test("only the first build for the active commit receives a version tag", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  const version = await outpost.approve();

  assert.match(version!, /^[a-f0-9]{24}$/);
  assert.equal(await outpost.approve(), version);
  assert.equal(await outpost.approve(build.commit, "another"), undefined);
  assert.equal(await outpost.approve("another"), undefined);
  assert.equal(await outpost.approve(build.commit, "build-0", "another"), undefined);

  await outpost.poller.alarm();
  assert.equal(await outpost.approve(), undefined);
});

test("a missing approved build still blocks cleanup and publication after the deadline", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  await outpost.approve();
  outpost.cloudflare.builds.length = 0;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 600_000 });

  await outpost.poller.alarm();

  await assert.rejects(outpost.destroy(), /Waiting for the build/);
  await assert.rejects(outpost.deploy([await source("dev", "new")]), /Waiting for the build/);
  assert.equal(outpost.pushes, 1);
  assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
});

test("when the first start is lost the alarm closes that commit before retrying", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("before start");
  const first = outpost.cloudflare.head!;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 600_000 });
  await outpost.poller.alarm();
  assert.equal(await outpost.approve(first), undefined);

  t.mock.timers.tick(120_000);
  await outpost.open().alarm();

  assert.notEqual(outpost.cloudflare.head, first);
  assert.equal(await outpost.approve(first), undefined);
  assert.ok(await outpost.approve());
  assert.equal(outpost.pushes, 2);
});

test("removing an unclaimed commit prevents late jobs from publishing even after redeploy", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [old] } = await outpost.deploy();
  await outpost.destroy();

  assert.equal(await outpost.approve(old.commit), undefined);
  outpost.cloudflare.head = null;
  await outpost.deploy();
  assert.equal(await outpost.approve(old.commit, "old", old.owner), undefined);
  assert.ok(await outpost.approve());
});

test("syncing unchanged files never requeues a build on a newer ref", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [first] } = await outpost.deploy();
  const repeat = () => outpost.run({ action: "deploy", repo, target, sources: [outpost.source], ref: "new" });
  assert.deepEqual((await repeat()).started, []);

  await outpost.approve();
  await outpost.poller.alarm();

  assert.deepEqual((await repeat()).started, []);
  assert.equal(outpost.reports[0]?.report.ref, first.ref);
  assert.equal(outpost.pushes, 1);
});

for (const outcome of ["success", "fail"] as const) {
  test(`a ${outcome} result can record the approved version's application before cleanup`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.deploy();
    outpost.cloudflare.version = (await outpost.approve())!;
    outpost.cloudflare.built = outpost.cloudflare.app = true;
    outpost.cloudflare.builds[0]!.build_outcome = outcome;

    await outpost.poller.alarm();

    assert.deepEqual((await outpost.receipt())?.pins, { appId: "app", namespaceId: "do" });
    outpost.cloudflare.appRecord.id = "replacement";
    await assert.rejects(outpost.destroy(), /ambiguous/);
    assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
  });
}

test("a failed image can leave only a verified namespace, which a new source can reuse", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  outpost.cloudflare.version = (await outpost.approve())!;
  outpost.cloudflare.built = true;
  outpost.cloudflare.builds[0]!.build_outcome = "fail";
  await outpost.poller.alarm();

  await outpost.deploy([await source("dev", "fix")]);

  assert.equal((await outpost.receipt())?.pins?.namespaceId, "do");
  assert.equal(outpost.pushes, 2);
});

test("even matching bindings cannot authorize a new application on an unrelated version", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  const version = await outpost.approve();
  outpost.cloudflare.built = outpost.cloudflare.app = true;
  outpost.cloudflare.version = "unrelated";

  await assert.rejects(outpost.destroy(), /serving version cannot prove/);
  await assert.rejects(outpost.deploy(), /serving version cannot prove/);
  assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));

  outpost.cloudflare.version = version!;
  await outpost.destroy();
  assert.ok(outpost.writes.includes("DELETE /containers/applications/app"));
});

test("a hub that starts draining during the delay closes the failed check and releases its hash", async (t) => {
  const { outpost, build, advance } = await failedBuild(t);
  t.mock.method(outpost.poller, "retry", async () => false);
  advance(120_000);

  await outpost.poller.alarm();

  assert.equal(outpost.watch(build.commit), undefined);
  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.equal((await outpost.receipt())?.source?.hash, "");
  assert.equal(outpost.pushes, 1);
});

test("a definite start rejection schedules one retry without waiting for the claim deadline", async (t) => {
  const outpost = await localOutpost(t);
  const before = Date.now();

  outpost.cloudflare.interrupt = "reject";
  await outpost.deploy();

  await outpost.fire();
  assert.equal(outpost.reports[0]?.report.state, "queued");
  const retryAt = outpost.watch(outpost.cloudflare.head!)?.retryAt!;
  assert.ok(retryAt >= before + 120_000 && retryAt <= Date.now() + 120_000);
  assert.equal(await outpost.approve(), undefined);
  assert.deepEqual((await outpost.deploy()).started, []);
  assert.equal(outpost.starts, 1);
});

test("cleanup cancels the pending retry after a rejected start", async (t) => {
  const outpost = await localOutpost(t);
  outpost.cloudflare.interrupt = "reject";
  await outpost.deploy();

  await outpost.destroy();

  assert.equal(outpost.values.size, 0);
  assert.equal(outpost.pushes, 1);
  assert.equal(outpost.starts, 1);
});

for (const change of ["removed", "replaced"]) {
  test(`the retry cannot push when an application was ${change} after the failure report`, async (t) => {
    const outpost = await localOutpost(t);
    const { started: [build] } = await outpost.deploy();
    outpost.cloudflare.version = (await outpost.approve())!;
    outpost.cloudflare.built = outpost.cloudflare.app = true;
    outpost.cloudflare.builds[0]!.build_outcome = "fail";
    await outpost.poller.alarm();
    if (change === "removed") outpost.cloudflare.app = false;
    else outpost.cloudflare.appRecord.id = "replacement";

    await assert.rejects(outpost.poller.retry(outpost.watch(build.commit)!), /ambiguous|target .* changed/);
    assert.equal(outpost.pushes, 1);
  });
}

test("a build cannot take an expired claim even if the alarm is late", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [first] } = await outpost.deploy();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 600_000 });

  assert.equal(await outpost.approve(), undefined);
});

test("a persistent deployment error stops waking the Container after three attempts", async (t) => {
  const { outpost, build, advance } = await failedBuild(t);
  const retry = t.mock.method(outpost.poller, "retry", async () => { throw new Error("Ownership changed"); });
  advance(120_000);
  await outpost.poller.alarm();
  await outpost.poller.alarm();
  assert.equal(retry.mock.callCount(), 1);

  for (const delay of [30_000, 60_000, 120_000]) {
    advance(delay);
    await outpost.poller.alarm();
  }

  assert.equal(retry.mock.callCount(), 3);
  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.equal(outpost.watch(build.commit), undefined);
  assert.equal((await outpost.receipt())?.source?.hash, "");
});


test("accepting a retry during an alarm preserves the new commit's immediate wakeup", async (t) => {
  const { outpost, advance } = await failedBuild(t);
  advance(120_000);

  await outpost.fire();

  assert.equal(outpost.pushes, 2);
  assert.equal(await outpost.journal.storage.getAlarm(), Date.now());
});

test("the old check closes if new source stalls before its push", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [old] } = await outpost.deploy();
  outpost.cloudflare.interrupt = "before push";
  await assert.rejects(outpost.deploy([await source("dev", "next")]), /Interrupted before push/);

  await outpost.fire();

  assert.equal(outpost.reports.at(-1)?.report.state, "cancelled");
  assert.equal(outpost.watch(old.commit), undefined);
  assert.equal(await outpost.approve(old.commit), undefined);
  assert.equal(await outpost.journal.storage.getAlarm(), null);
});

test("a retry that loses to a new push reports cancellation on the old ref", async (t) => {
  const { outpost, advance } = await failedBuild(t);
  advance(120_000);
  t.mock.method(outpost.poller, "retry", async () => {
    await outpost.run({ action: "deploy", target, repo, ref: "next", sources: [await source("dev", "new")] });
    return false;
  });

  await outpost.poller.alarm();

  const report = outpost.reports.at(-1)!.report;
  assert.equal(report.state, "cancelled");
  assert.equal(report.ref, "ref");
  assert.equal(report.superseded, true);
});
