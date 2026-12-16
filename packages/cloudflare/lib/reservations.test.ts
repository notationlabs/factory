import assert from "node:assert/strict";
import { test } from "node:test";
import { localOutpost } from "../workers/test/outpost.ts";

test("a name claimed between lookup and create prevents any Worker upload", async (t) => {
  const outpost = await localOutpost(t);
  outpost.cloudflare.conflict = true;
  await assert.rejects(outpost.deploy(), /status 409/);
  assert.ok(outpost.writes.includes("POST /workers/workers"));
  assert.ok(!outpost.writes.some((event) => event.startsWith("PUT") || event === "push"));
});

for (const [field, change] of [
  ["ID", { tag: "other" }], ["script", { worker: true }], ["trigger", { trigger: true }],
] as const) {
  test(`a changed ${field} while recording the reservation blocks the placeholder upload`, async (t) => {
    const outpost = await localOutpost(t);
    outpost.afterJournal((op) => {
      if (op.op === "pin" && op.creating === "worker" && op.pins.tag) Object.assign(outpost.cloudflare, change);
    });

    await assert.rejects(outpost.deploy(), /Cannot verify ownership/);
    assert.ok(!outpost.writes.some((event) => event.startsWith("PUT") || event === "push"));
  });
}

test("an operator can only confirm a reservation with the original empty repo and Worker", async (t) => {
  const { interruptDeployment, cloudflare, repair } = await localOutpost(t);
  await interruptDeployment("after reservation");

  await assert.rejects(repair("worker", "", "wrong"), /repo ID/);
  cloudflare.head = "other";
  await assert.rejects(repair("worker"), /empty Worker/);
  cloudflare.head = null;
  cloudflare.worker = true;
  await assert.rejects(repair("worker"), /empty Worker/);

  cloudflare.worker = false;
  await repair("worker");
  await assert.rejects(repair("worker"), /empty Worker/);
});

for (const action of ["deploy", "destroy"] as const) {
  test(`after losing the reservation response, ${action} requires the confirmed Worker ID`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment("after reservation");
    const resume = outpost[action];
    await assert.rejects(resume(), /reserved Worker ID/);

    await outpost.repair("worker");
    outpost.cloudflare.tag = "replacement";
    await assert.rejects(resume(), /reserved Worker ID/);
    assert.ok(outpost.writes.every((event) => event.startsWith("POST")));
    outpost.cloudflare.tag = "tag";
    await resume();
    assert.equal(outpost.writes.filter((event) => event === "POST /workers/workers").length, 1);
    assert.equal(outpost.writes.filter((event) => event.startsWith("PUT")).length, action === "deploy" ? 1 : 0);
    assert.equal(outpost.cloudflare.reserved, action === "deploy");
  });
}

test("an interrupted empty repo needs explicit confirmation of its exact ID", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.interruptDeployment("after repo");
  await assert.rejects(outpost.deploy(), /Untracked/);
  await assert.rejects(outpost.repair("repo", "", "different"), /repo ID/);
  await outpost.repair("repo");
  await assert.rejects(outpost.repair("repo"), /empty repo/);
  assert.equal((await outpost.deploy()).started.length, 1);
  assert.equal(outpost.writes.filter((event) => event.endsWith("/repos")).length, 1);
});
