import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Build } from "../lib/deployment/builds.ts";
import { type Stored, watchKey } from "./build-journal.ts";
import { legacyOutpost, repo } from "./test/outpost.ts";

async function watchedBuild(t: TestContext, outcome: Build["build_outcome"]) {
  const outpost = await legacyOutpost(t);
  const { worker, rpc, cloudflare } = outpost;
  cloudflare.built = cloudflare.app = false;
  const build = { worker, tag: "tag", container: "dev", repo, ref: "ref", hash: "hash", commit: "commit", build: "original" };
  const intent = { ...build, previous: null, manual: true, nonce: "nonce", timestamp: 1 };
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
  test(`an early ${state} report clears the queued deployment reply`, async (t) => {
    const { outpost, build, watch } = await watchedBuild(t, outcome);
    assert.deepEqual((await outpost.receipt())?.queued, build);

    await outpost.poller.alarm();

    assert.deepEqual(outpost.reports.map(({ report }) => [report.commit, report.state]), [[build.commit, state]]);
    assert.equal((await outpost.receipt())?.queued, undefined);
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
    assert.equal((await outpost.receipt())?.hash, hash);

    outpost.gateway.available = true;
    await outpost.open().alarm();
    assert.deepEqual(outpost.reports.map(({ report }) => report.state), [outcome, outcome]);
    assert.equal(reads.mock.callCount(), 1);
    assert.equal(watch(), undefined);
    const receipt = await outpost.receipt();
    assert.equal(receipt?.queued, undefined);
    assert.equal(receipt?.hash, hash);
  });
}

test("a new publication while checking build history prevents a retry of the old source", async (t) => {
  const { outpost, build, intent, watch, update } = await watchedBuild(t, "fail");
  await update({ since: 0, retryAt: 1 });
  const next = { ...build, commit: "new", hash: "new-hash" };
  outpost.cloudflare.listBuilds = async () => {
    await outpost.rpc({ op: "reserve", intent: { ...intent, ...next } });
    await outpost.rpc({ op: "accept", build: next });
    return outpost.cloudflare.builds;
  };

  await outpost.poller.alarm();

  assert.equal(outpost.starts, 0);
  assert.equal(watch(), undefined);
  assert.deepEqual((await outpost.receipt())?.queued, next);
});

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { open, ready };
}

test("deletion waits for an in-flight retry reservation and refuses the pending build", async (t) => {
  const { outpost, build, watch, update } = await watchedBuild(t, "fail");
  await update({ since: 0, retryAt: 1 });
  const saving = gate();
  const resume = gate();
  const response = gate();
  const { storage } = outpost.journal;
  const put = storage.put;
  storage.put = async (key, value) => {
    if ((value as Stored).starting) {
      saving.open();
      await resume.ready;
    }
    await put(key, value);
  };
  outpost.cloudflare.beforeStart = () => response.ready;
  outpost.cloudflare.interrupt = "before start";

  const alarm = outpost.poller.alarm();
  await saving.ready;
  const deleting = assert.rejects(outpost.rpc({ op: "deleting", worker: build.worker, builds: outpost.cloudflare.builds }), /retry/);
  await new Promise((resolve) => setImmediate(resolve));
  resume.open();
  await deleting;

  assert.equal(outpost.starts, 1);
  assert.equal(watch()?.trigger, "trigger");
  assert.equal(watch()?.repoId, "repo-id");
  assert.deepEqual(watch()?.starting?.before, ["original"]);
  response.open();
  await alarm;
  assert.ok(watch()?.starting);
});

test("an unconfirmed retry blocks cleanup and publication until its exact build stops", async (t) => {
  const { outpost, intent, watch, update } = await watchedBuild(t, "fail");
  const { cloudflare, rpc, poller, worker } = outpost;
  const remove = () => rpc({ op: "deleting", worker, builds: cloudflare.builds });
  await update({ since: 0, retryAt: 1 });
  cloudflare.interrupt = "after start";
  await poller.alarm();
  const retry = cloudflare.builds.pop()!;
  await poller.alarm();

  await assert.rejects(remove(), /retry/);
  await assert.rejects(rpc({ op: "forget", worker }), /retry/);
  await assert.rejects(rpc({ op: "reserve", intent: { ...intent, commit: "new" } }), /retry/);

  cloudflare.builds.push(retry);
  cloudflare.triggerRecord.trigger_uuid = "replacement";
  await poller.alarm();
  assert.ok(watch()?.starting);
  cloudflare.triggerRecord.trigger_uuid = "trigger";
  cloudflare.artifact.id = "replacement";
  cloudflare.triggerRecord.repo_connection.repo_id = "replacement";
  await poller.alarm();
  assert.ok(watch()?.starting);

  cloudflare.artifact.id = "repo-id";
  cloudflare.triggerRecord.repo_connection.repo_id = "repo-id";
  await poller.alarm();
  assert.equal(watch()?.starting, undefined);
  assert.equal(watch()?.build, retry.build_uuid);
  assert.equal(outpost.starts, 1);
  cloudflare.builds.pop();
  await assert.rejects(remove(), /Waiting for the build/);
  cloudflare.builds.push(retry);
  assert.equal((await remove()).deleting, true);
});
