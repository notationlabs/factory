import assert from "node:assert/strict";
import { test } from "node:test";
import { NodeDurableRuntime } from "@notation/core";
import { deploymentScope, reconcile } from "./deployment/deploy.ts";
import { triggerFor } from "./deployment/builds.ts";
import { idle } from "./deployment/ownership.ts";
import { legacyOutpost, type LocalOutpost, localOutpost, repo, secret, target } from "../workers/test/outpost.ts";

test("first-sync removal imports without source and deletes only the verified graph in order", async (t) => {
  const outpost = await legacyOutpost(t);
  await outpost.adopt("");
  assert.deepEqual(outpost.writes, []);
  assert.deepEqual((await outpost.destroy()).state, []);
  assert.deepEqual(outpost.writes, [
    "DELETE /builds/triggers/trigger", "DELETE /containers/applications/app",
    "DELETE /workers/workers/tag", `DELETE /artifacts/namespaces/hub-namespace/repos/${outpost.worker}`,
  ]);
});

test("an empty replacement store cannot acknowledge removal of a tracked live outpost", async (t) => {
  const outpost = await legacyOutpost(t);
  const { worker, container } = outpost.source;
  await assert.rejects(outpost.destroy([{ worker, container }]), /Missing deployment state/);
  assert.deepEqual(outpost.writes, []);
});

const conflicts: [string, (live: LocalOutpost["cloudflare"]) => void, RegExp][] = [
  ["Artifacts repo ID", (live) => live.artifact.id = "other", /Artifacts repo ID/],
  ["Git remote", (live) => live.artifact.remote = "https://elsewhere.example/", /remote differs/],
  ["Worker ID", (live) => live.tag = "other", /Worker ID/],
  ["trigger ID", (live) => live.triggerRecord.trigger_uuid = "other", /trigger ID differs/],
  ["router binding", (live) => live.bindings.find((b) => b.name === "SERVICES")!.service = "other", /bindings have changed/],
  ["Durable Object namespace", (live) => live.appRecord.durable_objects.namespace_id = "other", /different Durable Object namespace/],
  ["application ID", (live) => live.appRecord.id = "other", /application is ambiguous/],
  ["traffic split", (live) => live.split = true, /no single serving Worker version/],
];

for (const [field, replace, reason] of conflicts) {
  test(`a changed ${field} blocks deletion before Factory writes to Cloudflare`, async (t) => {
    const { adopt, cloudflare, destroy, writes } = await legacyOutpost(t);
    await adopt();
    replace(cloudflare);

    await assert.rejects(destroy(), reason);
    assert.deepEqual(writes, []);
  });
}

test("a build that can still publish blocks all deletions", async (t) => {
  const { adopt, cloudflare, destroy, writes } = await legacyOutpost(t);
  await adopt();
  cloudflare.builds.push({
    build_uuid: "in-flight", status: "running", build_outcome: null, created_on: new Date().toISOString(),
  });

  await assert.rejects(destroy(), /still publish/);
  assert.deepEqual(writes, []);
});

for (const parent of ["artifact", "outpost"]) {
  test(`a missing ${parent} record stops removal even when the Build still has its ID`, async (t) => {
    const outpost = await legacyOutpost(t);
    await outpost.adopt();
    const runtime = new NodeDurableRuntime({ databasePath: outpost.databasePath, deployment: await deploymentScope(target, repo) });
    t.after(() => runtime.close());
    const records = await runtime.state.values();
    t.mock.method(runtime.state, "values", async () => records.filter(({ id }) => !id.startsWith(`${parent}:`)));
    await assert.rejects(reconcile({ action: "destroy", target, repo }, {
      token: secret, journal: (op) => outpost.journal.handle(op),
    }, runtime), /Incomplete outpost graph/);
    assert.deepEqual(outpost.writes, []);
  });
}

test("a running build on the last page blocks deletion", async (t) => {
  const pages: number[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const page = Number(new URL(url).searchParams.get("page"));
    pages.push(page);
    return Response.json({
      success: true, result_info: { page, total_pages: 2 },
      result: [{ build_uuid: String(page), status: page === 1 ? "stopped" : "running" }],
    });
  });
  await assert.rejects(idle(secret, target, "worker", "tag"), /still publish/);
  assert.deepEqual(pages, [1, 2]);
});

for (const [issue, result, reason] of [["partial", [], /Incomplete/], ["malformed", {}, /Invalid/]] as const) {
  test(`a ${issue} list of triggers cannot establish ownership`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, result, result_info: { total_count: 1 } }));

    await assert.rejects(triggerFor(secret, target, "worker", "tag", "repo"), reason);
  });
}

test("a destroy resumes after losing the response to a trigger delete", async (t) => {
  const outpost = await legacyOutpost(t);
  await outpost.adopt();
  outpost.cloudflare.interrupt = "after trigger delete";
  await assert.rejects(outpost.destroy(), /Interrupted after trigger delete/);
  assert.equal(outpost.cloudflare.worker, true);
  assert.deepEqual((await outpost.destroy()).state, []);
  assert.equal(outpost.cloudflare.repo, false);
});

test("a build accepted before it appears in history blocks removal until the exact build stops", async (t) => {
  const outpost = await localOutpost(t);
  const first = (await outpost.deploy()).started[0]!;
  await outpost.approve();
  const accepted = outpost.cloudflare.builds.pop()!;
  await assert.rejects(outpost.destroy(), /Waiting for the build/);
  outpost.cloudflare.builds.push({ ...accepted, build_uuid: "different", build_trigger_metadata: { commit_hash: first.commit } });
  await assert.rejects(outpost.destroy(), /Waiting for the build/);
  outpost.cloudflare.builds.push({ ...accepted, trigger: { trigger_uuid: "other" } });
  await assert.rejects(outpost.destroy(), /Waiting for the build/);
  assert.ok(!outpost.writes.some((event) => event.startsWith("DELETE")));
  outpost.cloudflare.builds[1] = accepted;
  assert.deepEqual((await outpost.destroy()).state, []);
});

for (const point of ["after repo", "after reservation", "after placeholder", "after trigger", "after push", "reject", "after start", "after watch"]) {
  test(`removal resumes directly ${point} without publishing`, async (t) => {
    const outpost = await localOutpost(t);
    await outpost.interruptDeployment(point);
    const { worker, container } = outpost.source;
    const remove = () => outpost.destroy([{ worker, container }]);
    const count = outpost.writes.length;
    assert.deepEqual((await remove()).state, []);
    assert.ok(outpost.writes.length > count);
    assert.ok(outpost.writes.slice(count).every((event) => event.startsWith("DELETE")));
    assert.equal(outpost.cloudflare.worker || outpost.cloudflare.repo || outpost.cloudflare.trigger, false);
    assert.equal(outpost.values.size, 0);
  });
}

test("a build that starts after preflight blocks removal without locking an untouched outpost", async (t) => {
  const outpost = await legacyOutpost(t);
  await outpost.adopt();
  outpost.afterJournal((op) => {
    if (op.op === "checkIdle") outpost.cloudflare.builds.push({
      build_uuid: "new", status: "running", build_outcome: null, created_on: new Date().toISOString(),
    });
  });

  await assert.rejects(outpost.destroy(), /still publish/);
  assert.notEqual((await outpost.receipt())?.state, "deleting");

  assert.deepEqual((await outpost.deploy()).started, []);
  assert.deepEqual(outpost.writes, []);
});

test("a managed trigger changed back to an unguarded Wrangler command blocks sync and removal", async (t) => {
  const outpost = await localOutpost(t);
  await outpost.deploy();
  outpost.cloudflare.triggerRecord.deploy_command = "npx wrangler deploy";
  const before = [...outpost.writes];

  await assert.rejects(outpost.deploy(), /deployment command/);
  await assert.rejects(outpost.destroy(), /deployment command/);

  assert.deepEqual(outpost.writes, before);
});
