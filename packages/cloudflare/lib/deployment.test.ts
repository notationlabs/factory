import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { isNameSafe } from "@notation/core/config";
import { sourceKey } from "./deployment/protocol.ts";
import { deploymentScope } from "./deployment/deploy.ts";
import { stateStore } from "../workers/test/workerd.ts";
import { legacyOutpost, localOutpost, repo, secret, target } from "../workers/test/outpost.ts";

test("adoption records the existing repo, Worker and build without publishing", async (t) => {
  const { adopt, worker, writes, cloudflare } = await legacyOutpost(t);

  const { state, started } = await adopt();

  assert.deepEqual(state.map(({ id }) => id).sort(), [`artifact:${worker}`, `build:${worker}`, `outpost:${worker}`]);
  assert.deepEqual(started, []);
  assert.equal(cloudflare.head, "legacy");
  assert.deepEqual(writes, []);
});

test("repeating adoption and syncing unchanged source leave the outpost alone", async (t) => {
  const { adopt, deploy, writes } = await legacyOutpost(t);
  await adopt();

  await adopt();
  const { started } = await deploy();

  assert.deepEqual(started, []);
  assert.deepEqual(writes, []);
});

test("a changed source only publishes on the sync after adoption", async (t) => {
  const { adopt, deploy, writes } = await legacyOutpost(t);

  await adopt("1".repeat(64));
  assert.deepEqual(writes, []);

  await deploy();
  assert.deepEqual(writes, ["PATCH /builds/workers/tag", "push"]);
});

test("a new outpost gets one placeholder, push and build even if the sync repeats", async (t) => {
  const outpost = await localOutpost(t);

  const { started } = await outpost.deploy();
  const writes = [...outpost.writes];
  await outpost.deploy();

  assert.equal(started[0]?.commit, outpost.cloudflare.head);
  assert.ok(await outpost.journal.storage.getAlarm());
  assert.deepEqual(outpost.writes.filter((write) => write.endsWith("/versions")), ["POST /workers/workers/tag/versions"]);
  assert.equal(outpost.pushes, 1);
  assert.equal(outpost.starts, 1);
  assert.deepEqual(outpost.writes, writes);
});

test("neither the Notation records nor the workflow journal contain source or tokens", async (t) => {
  const { deploy, source, databasePath } = await localOutpost(t);

  const { state } = await deploy();

  const recorded = readFileSync(databasePath);
  for (const value of [secret, source.publishKey, ...Object.values(source.files)]) {
    assert.equal(recorded.includes(value), false);
    assert.equal(JSON.stringify(state).includes(value), false);
  }
});

test("fresh Node runtimes share an authenticated outpost deployment on local workerd", { timeout: 30_000 }, async (t) => {
  const { state } = await stateStore(t);
  const outpost = await legacyOutpost(t, state);
  assert.equal((await outpost.adopt()).state.length, 3);
  assert.deepEqual((await outpost.deploy()).started, []);
  assert.deepEqual(outpost.writes, []);
  assert.deepEqual((await outpost.destroy()).state, []);
  assert.equal(outpost.cloudflare.repo, false);
});

test("the deployment scope is name-safe, case-insensitive and isolated by hub and repo", async () => {
  const scope = await deploymentScope(target, repo);
  assert.ok(isNameSafe(scope.app) && isNameSafe(scope.stage));
  assert.deepEqual(await deploymentScope(target, repo.toLowerCase()), scope);
  assert.notDeepEqual(await deploymentScope(target, repo + "-fork"), scope);
  assert.notDeepEqual(await deploymentScope({ ...target, prefix: "other" }, repo), scope);
});

test("a placeholder with a pending legacy watch is adopted without pushing or resetting its retry", async (t) => {
  const outpost = await legacyOutpost(t);
  outpost.cloudflare.built = outpost.cloudflare.app = false;
  const pending = { ...outpost.source, repo, ref: "old", tag: "tag", commit: "legacy", since: 1234, retried: true };
  const key = `${outpost.worker}/legacy`;
  outpost.values.set(key, pending);
  await outpost.adopt();
  assert.deepEqual(outpost.values.get(key), pending);
  assert.deepEqual(outpost.writes, []);
  outpost.cloudflare.built = outpost.cloudflare.app = true;
  await assert.rejects(outpost.deploy([]), /serving version cannot prove/);
  assert.deepEqual(outpost.writes, []);
});

test("a partial legacy build survives re-import after its source hash disappears", async (t) => {
  const outpost = await legacyOutpost(t);
  outpost.cloudflare.app = false;
  await outpost.adopt();
  await outpost.adopt("");
  assert.deepEqual(outpost.writes, []);
  assert.deepEqual((await outpost.destroy()).state, []);
});

test("a late legacy inventory cannot roll back a published source or force an adoption update", async (t) => {
  const outpost = await localOutpost(t);
  const { started: [build] } = await outpost.deploy();
  const before = outpost.writes.length;
  await outpost.adopt("a".repeat(64));
  assert.equal((await outpost.receipt())?.hash, outpost.source.hash);
  assert.deepEqual((await outpost.deploy()).started, [build]);
  assert.equal(outpost.writes.length, before);
});

for (const built of [true, false]) {
  test(`an old watch can fail before adoption of a ${built ? "live Worker" : "placeholder"}`, async (t) => {
    const outpost = await legacyOutpost(t);
    const { worker, cloudflare, source } = outpost;
    cloudflare.app = cloudflare.built = built;
    outpost.kv.set(sourceKey(worker), source.hash);
    outpost.values.set(`${worker}/legacy`, {
      worker, repo, ref: "old", container: source.container, tag: "tag", hash: source.hash, commit: "legacy", since: Date.now(),
    });
    cloudflare.builds.push({
      build_uuid: "old", status: "stopped", build_outcome: "fail", build_trigger_metadata: { commit_hash: "legacy" },
      created_on: new Date().toISOString(),
    });

    await outpost.poller.alarm();
    assert.equal(outpost.reports.at(-1)?.report.state, "failure");
    await outpost.adopt();

    assert.deepEqual(outpost.writes, []);
    assert.equal((await outpost.deploy()).started.length, 1);
    assert.deepEqual(outpost.writes, ["PATCH /builds/workers/tag", "push"]);
  });
}
