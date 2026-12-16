import assert from "node:assert/strict";
import { test } from "node:test";
import { localHub } from "./test/hub.ts";

test("a webhook builds once and signed reports reach the router on the right commit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const hub = await localHub(t);
  await hub.push("first");
  await hub.poll();
  await hub.push("first");

  assert.ok(await hub.claim("build-0"));
  t.mock.timers.tick(30_000);
  await hub.poll();

  assert.equal(hub.outpost.pushes, 1);
  assert.deepEqual(hub.checks, [["first", "queued"], ["first", "success"]]);
  assert.equal((await hub.latest())?.state, "success");
});

test("superseding a queued build closes its check without overwriting the new build", async (t) => {
  const hub = await localHub(t);
  await hub.push("old");
  await hub.poll();

  await hub.push("new");
  await hub.poll();

  assert.deepEqual(hub.checks, [["old", "queued"], ["old", "cancelled"], ["new", "queued"]]);
  assert.equal((await hub.latest())?.ref, "new");
});

test("the queue reports an ownership conflict immediately and stops", async (t) => {
  const hub = await localHub(t);
  await hub.push("old");
  hub.outpost.cloudflare.triggerRecord.deploy_command = "unexpected";

  await hub.push("new");

  const status = hub.statuses.at(-1)!;
  assert.equal(status.ref, "new");
  assert.match(status.error!, /Cannot verify.*trigger/);
  assert.equal(hub.alarm(), undefined);
  assert.equal(hub.outpost.pushes, 1);
});


test("a lost push reply resumes through the queue without a second Git commit", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const hub = await localHub(t);
  hub.outpost.cloudflare.interrupt = "after push";
  await hub.push("first");
  assert.equal(hub.statuses.length, 0);

  t.mock.timers.tick(30_000);
  await hub.fire();
  await hub.poll();

  assert.equal(hub.outpost.pushes, 1);
  assert.equal(hub.outpost.starts, 1);
  assert.deepEqual(hub.checks, [["first", "queued"]]);
  assert.equal(hub.statuses[0]?.state, "deployed");
});

test("Cloudflare refusing a Worker reservation stops the deploy queue", async (t) => {
  const hub = await localHub(t);
  hub.outpost.cloudflare.interrupt = "forbidden";

  await hub.push("first");

  assert.equal(hub.alarm(), undefined);
  assert.match(hub.statuses[0]?.error ?? "", /403/);
  assert.equal(hub.outpost.pushes, 0);
});


test("a placeholder that takes time to appear is checked again before the first push", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const hub = await localHub(t);
  hub.outpost.cloudflare.failNextRead.set(`/workers/scripts/${hub.outpost.worker}/deployments`, 404);

  await hub.push("first");
  assert.equal(hub.outpost.pushes, 0);
  assert.equal(hub.statuses.length, 0);

  t.mock.timers.tick(30_000);
  await hub.fire();
  assert.equal(hub.statuses[0]?.state, "deployed");
  assert.equal(hub.outpost.pushes, 1);
  assert.equal(hub.outpost.starts, 1);
});
