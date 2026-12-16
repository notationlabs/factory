import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyOutpost, localOutpost } from "../workers/test/outpost.ts";

test("a name claimed between lookup and create prevents any Worker upload", async (t) => {
  const outpost = await localOutpost(t);
  outpost.cloudflare.conflict = true;
  await assert.rejects(outpost.deploy(), /status 409/);
  assert.ok(outpost.writes.includes("POST /workers/workers"));
  assert.ok(!outpost.writes.some((event) => event.endsWith("/versions") || event === "push"));
});

const creates = {
  "after repo": "POST /artifacts/namespaces/hub-namespace/repos",
  "after reservation": "POST /workers/workers",
  "after trigger": "POST /builds/workers",
};

for (const [point, request] of Object.entries(creates)) {
  test(`a lost response ${point} creation recovers the original resource`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(point);

    const { started } = await outpost.deploy();

    assert.equal(started.length, 1);
    assert.equal(outpost.pushes, 1);
    assert.equal(outpost.starts, 1);
    assert.equal(outpost.writes.filter((event) => event === request).length, 1);
  });

  test(`losing the ownership marker ${point} creation blocks both sync and cleanup`, async (t) => {
    const { interruptDeployment, cloudflare, writes, destroy, deploy } = await localOutpost(t);
    await interruptDeployment(point);
    if (point === "after repo") cloudflare.artifact.description = "other";
    if (point === "after reservation") cloudflare.tags = ["other"];
    if (point === "after trigger") cloudflare.triggerRecord.deploy_command = "node factory-deploy.mjs other";
    const before = [...writes];

    await assert.rejects(deploy(), /Untracked|reservation|trigger/);
    await assert.rejects(destroy(), /Untracked|reservation|trigger/);
    assert.deepEqual(writes, before);
  });
}

test("a different Worker ID blocks the placeholder upload even with the original marker", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("before placeholder");
  outpost.cloudflare.tag = "replacement";

  await assert.rejects(outpost.deploy(), /Worker ID/);
  await assert.rejects(outpost.destroy(), /Worker ID/);
  assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
});

test("a timed out reservation is found by marker without reserving the name twice", async (t) => {
  const outpost = await localOutpost(t);
  outpost.cloudflare.interrupt = "reservation timeout";

  await outpost.deploy();

  assert.equal(outpost.writes.filter((request) => request === "POST /workers/workers").length, 1);
  assert.equal(outpost.starts, 1);
});

test("a rate limit after connecting the trigger leaves its creation marker recoverable", async (t) => {
  const outpost = await localOutpost(t);
  outpost.cloudflare.interrupt = "trigger readback";
  await assert.rejects(outpost.deploy(), /429/);

  await outpost.deploy();

  assert.equal(outpost.writes.filter((request) => request === "POST /builds/workers").length, 1);
  assert.equal(outpost.starts, 1);
});

test("an application that appeared during adoption cannot slip into the Worker record", async (t) => {
  const outpost = await legacyOutpost(t);
  outpost.cloudflare.app = outpost.cloudflare.built = false;
  outpost.afterJournal((op) => {
    if (op.op === "pin") outpost.cloudflare.app = outpost.cloudflare.built = true;
  });

  await assert.rejects(outpost.adopt(), /bindings .* changed/);
  await assert.rejects(outpost.destroy(), /serving version|Untracked/);
  assert.deepEqual(outpost.writes, []);
});
