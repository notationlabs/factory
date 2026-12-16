import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyOutpost, type LocalOutpost, localOutpost, repo, source, target } from "../workers/test/outpost.ts";

test("a retry after a lost Git response watches the pushed commit without pushing again", async (t) => {
  const outpost = await legacyOutpost(t);
  await outpost.adopt("1".repeat(64));
  await outpost.interruptDeployment("after push");
  const pushed = outpost.cloudflare.head;
  assert.equal((await outpost.receipt())?.pending?.commit, pushed);

  const { started } = await outpost.deploy();

  assert.equal(started[0]?.commit, pushed);
  assert.equal(started[0]?.build, undefined);
  assert.equal((await outpost.receipt())?.pending, undefined);
  assert.deepEqual(outpost.writes, ["push"]);
});

for (const point of ["before placeholder", "after placeholder", "before push", "after push", "after start", "before watch", "after watch"]) {
  test(`a first deployment interrupted ${point} recovers with one Git push and one build`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(point);
    assert.equal((await outpost.receipt())?.hash, point === "after watch" ? outpost.source.hash : "");

    const { started } = await outpost.deploy();

    assert.equal(started.length, 1);
    const [build] = started;
    assert.equal(build.commit, outpost.cloudflare.head);
    assert.equal(build.build, "build-0");
    assert.equal(outpost.cloudflare.builds.length, 1);
    assert.equal(outpost.pushes, 1);
    assert.equal((await outpost.receipt())?.hash, outpost.source.hash);
    assert.equal(outpost.watch(build.commit)?.build, build.build);
  });
}

test("after Cloudflare rejects a build, the next sync starts it against the existing commit", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("reject");
  const commit = outpost.cloudflare.head;
  assert.equal((await outpost.receipt())?.hash, "");

  const { started } = await outpost.deploy();

  assert.equal(started[0]?.commit, commit);
  assert.equal(outpost.pushes, 1);
  assert.equal(outpost.starts, 2);
  assert.equal(outpost.cloudflare.builds.length, 1);
  assert.equal(outpost.watch(started[0].commit)?.build, "build-0");
  assert.equal((await outpost.receipt())?.hash, outpost.source.hash);
});

test("losing the trigger response blocks publication until an operator confirms the trigger", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after trigger");
  await assert.rejects(outpost.deploy(), /Untracked/);
  assert.equal((await outpost.receipt())?.hash, "");
  assert.equal(outpost.starts, 0);

  await outpost.repair("trigger");
  const { started } = await outpost.deploy();

  assert.equal(started[0]?.commit, outpost.cloudflare.head);
  assert.equal(outpost.starts, 1);
  assert.equal(outpost.pushes, 1);
  assert.equal(outpost.watch(started[0].commit)?.build, "build-0");
  assert.equal((await outpost.receipt())?.hash, outpost.source.hash);
});

const changedTargets: [string, (live: LocalOutpost["cloudflare"]) => void, RegExp][] = [
  ["application replacement", (live) => live.appRecord.id = "other", /ambiguous/],
  ["application removal", (live) => live.app = false, /missing/],
  ["trigger replacement", (live) => live.triggerRecord.trigger_uuid = "other", /publication target .* changed/],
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
    assert.deepEqual(writes, []);
    const intent = (await receipt())?.pending;
    assert.ok(intent);

    cloudflare.appRecord.id = "app";
    cloudflare.app = true;
    cloudflare.bindings.find(({ name }) => name === "OUTPOSTS")!.namespace_id = "do";
    cloudflare.appRecord.durable_objects.namespace_id = "do";
    cloudflare.triggerRecord.trigger_uuid = "trigger";
    cloudflare.head = "legacy";
    assert.equal((await deploy([next])).started[0]?.commit, intent.commit);
    assert.deepEqual(writes, ["push"]);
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

test("ambiguous manual start results do not cause a duplicate start or a false acknowledgement", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after start");
  outpost.cloudflare.builds.push({ ...outpost.cloudflare.builds[0]!, build_uuid: "unrelated" });
  await assert.rejects(outpost.deploy(), /unique Workers Build/);
  assert.equal(outpost.starts, 1);
  assert.equal((await outpost.receipt())?.hash, "");
  await assert.rejects(outpost.repair("not-started"), /Cannot rule out/);
  await outpost.repair("started");
  assert.equal((await outpost.deploy()).started[0]?.build, "build-0");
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

for (const adopted of [true, false]) {
  test(`a ${adopted ? "legacy" : "new"} placeholder retains its first application ID across source changes`, async (t) => {
    const outpost = adopted ? await legacyOutpost(t) : await localOutpost(t);
    if (adopted) {
      outpost.cloudflare.app = outpost.cloudflare.built = false;
      await outpost.adopt();
    } else await outpost.deploy();
    outpost.cloudflare.app = outpost.cloudflare.built = true;
    await outpost.deploy();
    await outpost.deploy([await source("dev", "changed")]);
    outpost.cloudflare.appRecord.id = "replacement";
    await assert.rejects(outpost.destroy(), /ambiguous/);
    outpost.cloudflare.app = false;
    await assert.rejects(outpost.deploy(), /missing/);
    assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
  });
}

test("a failed first image can be corrected or removed without an application", async (t) => {
  const outpost = await localOutpost(t);
  const first = (await outpost.deploy()).started[0]!;
  outpost.cloudflare.built = true;
  await outpost.journal.failed(first);
  const next = (await outpost.deploy([await source("dev", "fix")])).started[0]!;
  assert.notEqual(next.commit, first.commit);
  assert.equal((await outpost.receipt())?.pins?.namespaceId, "do");
  await assert.rejects(outpost.destroy(), /Waiting for the build/);
  outpost.cloudflare.builds.push({
    ...outpost.cloudflare.builds[0]!, build_uuid: "corrected", build_trigger_metadata: { commit_hash: next.commit },
  });
  assert.deepEqual((await outpost.destroy()).state, []);
});

for (const interruption of ["superseded", "removal", "failure"]) {
  test(`cancelling an unpushed intent keeps the actual Git head after ${interruption}`, async (t) => {
    const outpost = await localOutpost(t);
    const first = (await outpost.deploy()).started[0]!;
    outpost.cloudflare.interrupt = "before push";
    await assert.rejects(outpost.deploy([await source("dev", "changed")]), /before push/);
    if (interruption === "removal") {
      outpost.afterJournal((op) => {
        if (op.op === "cancel") throw new Error("Interrupted after cancel");
      });
      await assert.rejects(outpost.destroy(), /Interrupted after cancel/);
      assert.equal((await outpost.receipt())?.commit, outpost.cloudflare.head);
    } else if (interruption === "failure") {
      outpost.cloudflare.builds[0]!.build_outcome = "fail";
      await outpost.poller.alarm();
      assert.equal((await outpost.receipt())?.hash, "");
    }
    const { started } = await outpost.deploy();
    assert.equal(started[0]?.commit, outpost.cloudflare.head);
    if (interruption === "failure") assert.notEqual(outpost.cloudflare.head, first.commit);
    else assert.deepEqual(started, [first]);
    assert.equal((await outpost.receipt())?.pending, undefined);
    assert.equal(outpost.pushes, interruption === "failure" ? 2 : 1);
  });
}

test("a superseded push never starts a manual build or watch for the old commit", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after push");
  const old = outpost.cloudflare.head;
  const next = (await outpost.deploy([await source("dev", "fix")])).started[0]!;
  assert.notEqual(next.commit, old);
  assert.equal(outpost.watch(old!), undefined);
  assert.equal(outpost.cloudflare.builds.length, 1);
});

test("only a verified, unstarted commit can be released for another deployment", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("before start");
  await assert.rejects(outpost.deploy(), /unique/);
  await assert.rejects(outpost.destroy(), /unique/);
  await assert.rejects(outpost.repair("not-started", "other"), /live publication/);
  await outpost.repair("not-started");
  await assert.rejects(outpost.repair("not-started"), /interrupted publication/);
  const old = outpost.cloudflare.head;
  assert.notEqual((await outpost.deploy()).started[0]!.commit, old);
});

for (const completed of [false, true]) {
  test(`a partial first deployment keeps its ${completed ? "completed" : "unacknowledged"} build across recovery`, async (t) => {
    const outpost = await localOutpost(t);
    const second = await source("other");
    outpost.cloudflare.unavailableRepo = second.worker;

    await assert.rejects(outpost.deploy([outpost.source, second]), /Second repo unavailable/);
    const first = (await outpost.receipt())?.queued;
    assert.ok(first);
    if (completed) {
      await outpost.poller.alarm();
      assert.equal(outpost.reports.at(-1)?.report.state, "success");
    }
    const tracked = [outpost.source, second].map(({ worker, container }) => ({ worker, container }));
    const recovered = await outpost.run({ action: "deploy", target, repo, ref: "next", sources: [outpost.source], tracked });
    assert.deepEqual(recovered.started, completed ? [] : [first]);
    assert.equal(outpost.cloudflare.builds.length, 1);
    assert.equal(outpost.pushes, 1);
    assert.equal(await outpost.journal.read(second.worker), undefined);
  });
}
