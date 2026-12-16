import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Build } from "../lib/deployment/builds.ts";
import { type Stored, watchKey } from "./build-journal.ts";
import { legacyOutpost, localOutpost, repo } from "./test/outpost.ts";

async function watchedBuild(t: TestContext, outcome: Build["build_outcome"]) {
  const outpost = await legacyOutpost(t);
  const { worker, rpc, cloudflare } = outpost;
  cloudflare.built = cloudflare.app = false;
  const build = { worker, tag: "tag", container: "dev", repo, ref: "ref", hash: "hash", commit: "commit", build: "original" };
  const intent = { ...build, previous: null, nonce: "nonce", timestamp: 1 };
  await rpc({ op: "reserve", intent });
  await rpc({ op: "accept", build });
  cloudflare.builds.push({
    build_uuid: build.build, build_trigger_metadata: { commit_hash: build.commit }, created_on: new Date().toISOString(),
    status: outcome ? "stopped" : "running", build_outcome: outcome,
  });
  const watch = () => outpost.watch(build.commit);
  const update = (fields: Partial<Stored>) => outpost.journal.storage.put(watchKey(build), { ...watch(), ...fields });
  return { outpost, build, intent, watch, update };
}

for (const [outcome, state] of [[null, "in_progress"], ["success", "success"]] as const) {
  test(`a build already reporting ${state} needs no queued check`, async (t) => {
    const { outpost, build, watch } = await watchedBuild(t, outcome);

    await outpost.poller.alarm();

    assert.deepEqual(outpost.reports.map(({ report }) => [report.commit, report.state]), [[build.commit, state]]);

    assert.equal(!!watch(), state === "in_progress");
  });
}

for (const outcome of ["success", "cancelled"] as const) {
  test(`a ${outcome} result survives a router outage beyond the build timeout and a restart`, async (t) => {
    const { outpost, build, watch, update } = await watchedBuild(t, outcome);
    const reads = t.mock.method(outpost.cloudflare, "listBuilds");
    const hash = outcome === "success" ? build.hash : "";
    await update({ since: 0 });

    outpost.gateway.available = false;
    await outpost.poller.alarm();
    assert.equal(watch()?.terminal?.state, outcome);
    assert.equal((await outpost.receipt())?.source?.hash, hash);

    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 30_000 });
    outpost.gateway.available = true;
    await outpost.open().alarm();
    assert.deepEqual(outpost.reports.map(({ report }) => report.state), [outcome, outcome]);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(watch(), undefined);
    const receipt = await outpost.receipt();

    assert.equal(receipt?.source?.hash, hash);
  });
}

test("an alarm that read an unclaimed watch cannot close a build approved in the meantime", async (t) => {
  const { outpost, watch, build } = await watchedBuild(t, null);
  const current = watch()!;
  const pending = { ...current, owner: "factory-owner", build: undefined };
  await outpost.journal.storage.put(watchKey(current), pending);
  const claim = { worker: build.worker, commit: build.commit, uuid: "approved", owner: pending.owner };
  const version = await outpost.journal.approve(claim);

  assert.equal(await outpost.journal.update(pending, { retryAt: 1 }), false);
  assert.equal(watch()?.build, "approved");
  assert.equal(await outpost.journal.approve(claim), version);
});

test("an alarm delivers other results before sending one due retry to Node", async (t) => {
  const { outpost, watch, build } = await watchedBuild(t, "success");
  for (const commit of ["retry1", "retry2"]) {
    const due = { ...watch()!, worker: commit, commit, retryAt: 1 };
    await outpost.journal.storage.put(`source:${commit}`, { state: "ready", source: { kind: "pushed", commit, hash: due.hash, ref: "ref" } });
    await outpost.journal.storage.put(watchKey(due), due);
  }
  const retry = t.mock.method(outpost.poller, "retry", async () => {
    assert.equal(outpost.reports[0]?.report.commit, build.commit);
    return false;
  });

  await outpost.poller.alarm();

  assert.equal(retry.mock.callCount(), 1);
  assert.ok(outpost.values.has("retry2/retry2"));
});

test("an accepted commit gets one queued check even if the deployer loses the reply", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after watch");

  await outpost.open().alarm();
  await outpost.open().alarm();

  assert.deepEqual(outpost.reports.map(({ report }) => [report.commit, report.state]), [[outpost.cloudflare.head, "queued"]]);
});

test("a stopped build with unverified bindings reports failure and keeps deletion blocked", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  await outpost.approve();
  outpost.cloudflare.built = true;
  outpost.cloudflare.version = "different";

  await outpost.poller.alarm();

  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.match(outpost.reports.at(-1)?.report.summary ?? "", /version/);
  assert.equal(outpost.watch(build.commit), undefined);
  await assert.rejects(outpost.destroy(), /version/);
});

test("a stopped build with a replaced trigger reports the conflict instead of polling forever", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  await outpost.approve();
  outpost.cloudflare.triggerRecord.deploy_command = "other";

  await outpost.poller.alarm();

  assert.equal(outpost.reports.at(-1)?.report.state, "failure");
  assert.match(outpost.reports.at(-1)?.report.summary ?? "", /trigger/);
  assert.equal(outpost.watch(build.commit), undefined);
});


test("a permanently undeliverable check stops waking the hub", async (t) => {
  const { outpost, watch } = await watchedBuild(t, "success");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  outpost.gateway.available = false;

  for (let i = 0; i < 9; i++) {
    await outpost.fire();
    t.mock.timers.tick(15 * 60_000);
  }

  assert.equal(outpost.reports.length, 9);
  assert.equal(watch(), undefined);
  assert.equal(await outpost.journal.storage.getAlarm(), null);
});

test("reporting queued cannot undo a start rejection received during delivery", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  const pending = outpost.watch(build.commit)!;
  await outpost.rpc({ op: "rejected", worker: build.worker, commit: build.commit });

  await outpost.journal.update(pending, { queued: true });

  assert.ok(outpost.watch(build.commit)?.retryAt);
  assert.equal(await outpost.approve(), undefined);
});


const readFailures = [
  ["Worker", "/workers/workers/:worker", 404],
  ["Artifacts repo", "/artifacts/namespaces/hub-namespace/repos/:worker", 404],
  ["deployments", "/workers/scripts/:worker/deployments", 404],
  ["serving version", "/workers/scripts/:worker/versions/serving", 403],
  ["placeholder", "/workers/scripts/:worker", 429],
  ["placeholder", "/workers/scripts/:worker", 503],
] as const;

for (const [resource, path, status] of readFailures) {
  test(`a ${status} reading the ${resource} after success leaves the watch for the next alarm`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const outpost = await localOutpost(t);
    const { started: [build] } = await outpost.deploy();
    await outpost.approve();
    outpost.cloudflare.failNextRead.set(path.replace(":worker", build.worker), status);

    await outpost.fire();

    assert.equal(outpost.reports.length, 0);
    assert.equal((await outpost.receipt())?.source?.hash, build.hash);
    t.mock.timers.tick(30_000);
    await outpost.fire();
    assert.equal(outpost.reports[0]?.report.state, "success");
    assert.equal(outpost.watch(build.commit), undefined);
  });
}
