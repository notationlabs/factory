import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { test, type TestContext } from "node:test";
import { deriveKey } from "@notation/factory/router";
import { buildWatch } from "../workers/test/workerd.ts";

test("workerd authorizes exactly one build UUID using a credential scoped to the Worker", async (t) => {
  const hub = await buildWatch(t);
  const worker = "outpost";
  const commit = "a".repeat(40);
  const owner = "factory-" + "a".repeat(32);
  const build = { worker, owner, commit, repo: "org/repo", ref: "source", hash: "hash", tag: "id", trigger: "trigger" };
  const key = await deriveKey("test-root", "publish:" + worker);
  const journal = (operation: unknown) => hub.dispatchFetch("http://builds.factory/", {
    method: "POST", body: JSON.stringify(operation),
  });
  const claim = (uuid: unknown, secret = key) => hub.dispatchFetch("https://router.example/_factory/publish", {
    method: "POST", headers: { authorization: "Bearer " + secret }, body: JSON.stringify({ worker, commit, owner, uuid }),
  });
  const uuid = crypto.randomUUID();
  await journal({ op: "reserve", intent: { ...build, previous: null } });
  assert.equal((await claim(uuid)).status, 425);
  await journal({ op: "accept", build });
  assert.equal((await claim(uuid, await deriveKey("test-root", "publish:another"))).status, 403);
  assert.equal((await claim([uuid])).status, 403);
  assert.equal((await claim("-".repeat(36))).status, 403);

  const contenders = [uuid, crypto.randomUUID()];
  const responses = await Promise.all(contenders.map((id) => claim(id)));

  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 403]);
  const winner = responses.findIndex(({ ok }) => ok);
  const tag = await responses[winner]!.text();
  assert.match(tag, /^[0-9a-f]{24}$/);
  assert.equal(await (await claim(contenders[winner]!)).text(), tag);
});

function buildCommand(t: TestContext, response: Response) {
  const key = "test-build-secret";
  const owner = "factory-" + "b".repeat(32);
  const commit = "c".repeat(40);
  const uuid = crypto.randomUUID();
  const worker = "worker";
  const original = { env: process.env, argv: process.argv };
  t.after(() => {
    Object.assign(process, original);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  process.argv = [process.execPath, "factory-deploy.mjs", owner];
  process.env = {
    PATH: "", FACTORY_WORKER: worker, FACTORY_ROUTER: "https://router.example", FACTORY_PUBLISH_KEY: key,
    WORKERS_CI_COMMIT_SHA: commit, WORKERS_CI_BUILD_UUID: uuid,
  };
  const deploy = t.mock.method(childProcess, "execFileSync", () => {
    assert.equal(process.env.FACTORY_PUBLISH_KEY, undefined);
  });
  syncBuiltinESMExports();
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(url.href, "https://router.example/_factory/publish");
    assert.equal(init.redirect, "error");
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${key}`);
    assert.deepEqual(JSON.parse(String(init.body)), { worker, owner, commit, uuid });
    return response;
  });

  return {
    run: () => import(new URL(`./deployment/factory-deploy.mjs?${uuid}`, import.meta.url).href),
    commands: () => deploy.mock.calls.map(({ arguments: args }) => args.slice(0, 2)),
  };
}

test("the deploy command passes Wrangler only the approved tag and strips the publish key", async (t) => {
  const tag = "a".repeat(24);
  const build = buildCommand(t, new Response(tag));

  await build.run();

  assert.deepEqual(build.commands(), [["npx", ["wrangler", "deploy", "--tag", tag]]]);
});

test("a rejected build exits without invoking Wrangler", async (t) => {
  const build = buildCommand(t, new Response(null, { status: 403 }));

  await assert.rejects(build.run(), /did not authorize/);

  assert.deepEqual(build.commands(), []);
});
