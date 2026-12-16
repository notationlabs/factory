import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { deriveKey } from "@notation/factory/router";
import { buildWatch, listen, testTLS } from "../workers/test/workerd.ts";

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

async function publish(t: TestContext, tag?: string) {
  const { directory, key, cert } = testTLS(t);
  const worker = "worker";
  const commit = "c".repeat(40);
  const owner = "factory-" + "b".repeat(32);
  const uuid = crypto.randomUUID();
  const router = await listen(t, createServer({ key, cert }, async (request, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.url, "/_factory/publish");
    assert.equal(request.headers.authorization, "Bearer test-key");
    let body = "";
    for await (const chunk of request) body += chunk;
    assert.deepEqual(JSON.parse(body), { worker, owner, commit, uuid });
    response.writeHead(tag ? 200 : 403).end(tag);
  }));

  // Only this child can find the stand-in for npx. It prints what Wrangler would receive.
  writeFileSync(join(directory, "npx"), '#!/bin/sh\nset -u\ntest -z "${FACTORY_PUBLISH_KEY-}" || exit 1\nprintf "%s " "$@"\n', { mode: 0o700 });
  const script = join(import.meta.dirname, "deployment/factory-deploy.mjs");
  return promisify(execFile)(process.execPath, [script, owner], {
    timeout: 10_000,
    env: {
      PATH: directory, NODE_EXTRA_CA_CERTS: join(directory, "cert.pem"),
      FACTORY_WORKER: worker, FACTORY_ROUTER: router, FACTORY_PUBLISH_KEY: "test-key",
      WORKERS_CI_COMMIT_SHA: commit, WORKERS_CI_BUILD_UUID: uuid,
    },
  });
}

test("the deploy command passes Wrangler only the approved tag and strips the publish key", async (t) => {
  const tag = "a".repeat(24);

  const { stdout } = await publish(t, tag);

  assert.equal(stdout.trim(), `wrangler deploy --tag ${tag}`);
});

test("a rejected build exits without invoking Wrangler", async (t) => {
  await assert.rejects(publish(t), { stdout: "", stderr: /did not authorize/ });
});
