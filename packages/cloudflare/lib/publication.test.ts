import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyOutpost, type LocalOutpost, localOutpost, repo, source, target } from "../workers/test/outpost.ts";

test("a retry after a lost Git response watches the pushed commit without pushing again", async (t) => {
  const outpost = await legacyOutpost(t);
  await outpost.adopt("1".repeat(64));
  await outpost.interruptDeployment("after push");
  const pushed = outpost.cloudflare.head;
  const staged = await outpost.receipt();
  assert.equal(staged?.state, "staging");
  assert.equal(staged.intent.commit, pushed);

  const { started } = await outpost.deploy();

  assert.equal(started[0]?.commit, pushed);
  assert.equal((await outpost.receipt())?.state, "ready");
  assert.deepEqual(outpost.writes, ["PATCH /builds/workers/tag", "push"]);
});

for (const point of ["before placeholder", "after placeholder", "before push", "after push", "before watch"]) {
  test(`a first deployment interrupted ${point} recovers with one push and one start`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(point);

    const { started: [build] } = await outpost.deploy();

    assert.equal(build.commit, outpost.cloudflare.head);
    assert.equal(outpost.pushes, 1);
    assert.equal(outpost.starts, 1);
    assert.equal(outpost.watch(build.commit)?.hash, outpost.source.hash);
  });
}

for (const point of ["after start", "after watch", "before start", "reject"]) {
  test(`an interruption ${point} leaves a durable watch without repeating the start`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(point);
    const before = [...outpost.writes];

    const { started } = await outpost.deploy();

    assert.deepEqual(started, []);
    assert.deepEqual(outpost.writes, before);
    assert.ok(outpost.watch(outpost.cloudflare.head!));
    assert.ok(await outpost.journal.storage.getAlarm());
  });
}

const changedTargets: [string, (live: LocalOutpost["cloudflare"]) => void, RegExp][] = [
  ["application replacement", (live) => live.appRecord.id = "other", /ambiguous/],
  ["application removal", (live) => live.app = false, /publication target .* changed/],
  ["trigger replacement", (live) => live.triggerRecord.trigger_uuid = "other", /trigger ID differs/],
  ["new Git head", (live) => live.head = "external", /changed before the push/],
  ["namespace replacement", (live) => {
    live.bindings.find(({ name }) => name === "OUTPOSTS")!.namespace_id = "other";
    live.appRecord.durable_objects.namespace_id = "other";
  }, /bindings have changed/],
];

for (const [change, replace, reason] of changedTargets) {
  test(`a ${change} between preparation and push blocks publication until the target is restored`, async (t) => {
    const { adopt, deploy, writes, cloudflare, receipt, afterJournal } = await legacyOutpost(t);
    await adopt();
    const next = await source("dev", "fix");
    afterJournal((op) => {
      if (op.op === "reserve") replace(cloudflare);
    });

    await assert.rejects(deploy([next]), reason);
    assert.deepEqual(writes, ["PATCH /builds/workers/tag"]);
    const staged = await receipt();
    assert.equal(staged?.state, "staging");
    const { intent } = staged;

    cloudflare.appRecord.id = "app";
    cloudflare.app = true;
    cloudflare.bindings.find(({ name }) => name === "OUTPOSTS")!.namespace_id = "do";
    cloudflare.appRecord.durable_objects.namespace_id = "do";
    cloudflare.triggerRecord.trigger_uuid = "trigger";
    cloudflare.head = "legacy";
    assert.equal((await deploy([next])).started[0]?.commit, intent.commit);
    assert.deepEqual(writes, ["PATCH /builds/workers/tag", "push"]);
  });
}

test("a terminal failure permits a new commit of the same source and stale failures cannot clear it", async (t) => {
  const outpost = await localOutpost(t);
  const first = (await outpost.deploy()).started[0]!;
  await outpost.journal.failed(first);
  const second = (await outpost.deploy()).started[0]!;
  assert.equal(second.hash, first.hash);
  assert.notEqual(second.commit, first.commit);
  await outpost.journal.failed(first);
  assert.equal(await outpost.journal.current(second), true);
  assert.equal(await outpost.journal.current(first), false);
  assert.equal(outpost.cloudflare.builds.length, 1);
  assert.equal(outpost.pushes, 2);
});

for (const where of ["after start", "before watch", "after watch"]) {
  test(`a replacement trigger ${where} cannot be imported or deleted`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(where);
    outpost.cloudflare.triggerRecord.trigger_uuid = "replacement";
    const count = outpost.writes.length;
    await assert.rejects(outpost.deploy(), /trigger ID differs/);
    await assert.rejects(outpost.destroy(), /trigger ID differs/);
    assert.equal(outpost.writes.length, count);
  });
}

test("reverting an interrupted change to the published source keeps the existing commit", async (t) => {
  const outpost = await localOutpost(t);
  const first = await outpost.deploy();
  outpost.cloudflare.interrupt = "before push";
  await assert.rejects(outpost.deploy([await source("dev", "changed")]), /before push/);

  const resumed = await outpost.deploy();

  assert.deepEqual(resumed.started, []);
  assert.equal(outpost.cloudflare.head, first.started[0]?.commit);
  assert.equal((await outpost.receipt())?.state, "ready");
  assert.equal(outpost.pushes, 1);
});

test("a superseded push never starts a manual build or watch for the old commit", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after push");
  const old = outpost.cloudflare.head;
  const next = (await outpost.deploy([await source("dev", "fix")])).started[0]!;
  assert.notEqual(next.commit, old);
  assert.equal(outpost.watch(old!), undefined);
  assert.equal(outpost.cloudflare.builds.length, 1);
});

test("a second resource failure leaves the first commit ready for a single start", async (t) => {
  const outpost = await localOutpost(t);
  const second = await source("other");
  outpost.cloudflare.unavailableRepo = second.worker;
  await assert.rejects(outpost.deploy([outpost.source, second]), /Second repo unavailable/);
  assert.equal(outpost.starts, 0);

  const { started } = await outpost.run({
    action: "deploy", target, repo, ref: "next", sources: [outpost.source], tracked: [outpost.source, second],
  });

  assert.equal(started[0]?.ref, "ref");
  assert.equal(outpost.starts, 1);
  assert.equal(outpost.pushes, 1);
});
