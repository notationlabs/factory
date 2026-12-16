import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { isNameSafe } from "@notation/core/config";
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
  assert.deepEqual(writes, ["push"]);
});

test("a new outpost gets one placeholder, push and build even if the sync repeats", async (t) => {
  const outpost = await localOutpost(t);

  const { started } = await outpost.deploy();
  const writes = [...outpost.writes];
  await outpost.deploy();

  assert.equal(started[0]?.build, "build-0");
  assert.ok(await outpost.journal.storage.getAlarm());
  assert.deepEqual(outpost.writes.filter((write) => write.startsWith("PUT")), [`PUT /workers/scripts/${outpost.worker}`]);
  assert.equal(outpost.pushes, 1);
  assert.equal(outpost.starts, 1);
  assert.deepEqual(outpost.writes, writes);
});

test("neither the Notation records nor the workflow journal contain source or tokens", async (t) => {
  const { deploy, source, databasePath } = await localOutpost(t);

  const { state } = await deploy();

  const recorded = readFileSync(databasePath);
  for (const value of [secret, ...Object.values(source.files)]) {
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
  await assert.rejects(outpost.deploy([]), /record its application/);
  assert.deepEqual(outpost.writes, []);
  await outpost.deploy();
  await assert.rejects(outpost.deploy([]), /Waiting for the build/);
  outpost.cloudflare.builds.push({
    build_uuid: "previous", build_trigger_metadata: { commit_hash: "legacy" },
    status: "stopped", build_outcome: "success", created_on: new Date().toISOString(),
  });
  await outpost.deploy([]);
  assert.equal(outpost.writes[1], "DELETE /containers/applications/app");
  assert.equal(outpost.values.size, 0);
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
