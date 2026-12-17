import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createResourceRegistry, NodeDurableRuntime, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph, defineResource } from "@notation/resource";
import * as v from "valibot";
import { importWorker } from "../workers/test/worker-import.ts";
import { OutpostWorkers } from "../resources/outpost-workers.ts";
import { checkEmptyNamespace, deleteNamespace, deleteRepo } from "./deployment/artifacts.ts";
import { type LifecycleRequest, runLifecycle, signLifecycle, verifyLifecycle } from "./outpost-workers.ts";

const url = "https://router.example";
const key = "test-sync-key";
const prefix = "hub--dev--outpost";

test("the router rejects an unknown lifecycle action", async (t) => {
  const { default: router } = await importWorker(() => import("../workers/router.ts"));
  const calls: LifecycleRequest[] = [];
  const env = {
    FACTORY_SYNC_KEY: { get: async () => key },
    FACTORY_DEPLOYER: { outpostLifecycle: async (request: LifecycleRequest) => {
      calls.push(request);
      return { done: true };
    } },
  } as unknown as Parameters<typeof router.fetch>[1];
  const send = (request: Request) => router.fetch(request, env, { waitUntil() {} });
  t.mock.method(globalThis, "fetch", async (endpoint: URL, init: RequestInit) => {
    const changed = JSON.parse(String(init.body));
    changed.action = "other";
    assert.equal((await send(new Request(endpoint, { ...init, body: JSON.stringify(changed) }))).status, 403);
    return send(new Request(endpoint, init));
  });
  await runLifecycle(url, key, prefix, "adopt");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.action, "adopt");
});

test("repo deletion waits for the name to disappear and sends DELETE only once", async (t) => {
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(init.method!);
    return methods.length < 4 ? Response.json({ success: true, result: { id: "old" } }) : new Response(null, { status: 404 });
  });
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => fn());

  await deleteRepo("fake", "acc", "namespace", "outpost");

  assert.deepEqual(methods, ["DELETE", "GET", "GET", "GET"]);
});

test("the final hub check tolerates a delayed deletion and never deletes an untracked repo", async (t) => {
  let remaining = 2;
  const read = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return Response.json({ success: true, result: remaining-- > 0 ? [{ name: "remaining" }] : [] });
  });
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => fn());

  await checkEmptyNamespace("fake", "acc", "namespace");
  assert.equal(read.mock.callCount(), 3);

  remaining = 100;
  await assert.rejects(checkEmptyNamespace("fake", "acc", "namespace"), /still contains repositories/);
  assert.equal(read.mock.callCount(), 8);
});

test("the namespace resource waits for asynchronous repo deletion and never removes an untracked repo", async (t) => {
  const calls: string[] = [];
  let remaining = 2;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const { pathname } = new URL(url);
    calls.push(`${init.method} ${pathname.split("/").at(-1)}`);
    if (init.method === "GET") return Response.json({ success: true, result: remaining-- > 0 ? [{ name: "untracked" }] : [] });
    return Response.json({ success: true, result: {} });
  });
  t.mock.method(globalThis, "setTimeout", (fn: () => void) => fn());
  await deleteNamespace("fake", "acc", "namespace");
  assert.deepEqual(calls, ["GET repos", "GET repos", "GET repos", "DELETE namespace"]);
  calls.length = 0;
  remaining = 100;
  await assert.rejects(deleteNamespace("fake", "acc", "namespace"), /still contains repositories/);
  assert.ok(calls.every((call) => call === "GET repos"));
});

test("the Worker refuses a redirected inventory without following it", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, "manual");
    return Response.redirect("https://elsewhere.example/");
  });

  await assert.rejects(checkEmptyNamespace("fake", "acc", "namespace"), /status 302/);
});

test("a malformed inventory response cannot authorize namespace deletion", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return new Response("unexpected gateway response");
  });
  await assert.rejects(deleteNamespace("fake", "acc", "namespace"), /Invalid Cloudflare response/);
});

test("each teardown step is signed for this router, prefix, action and time", async (t) => {
  const commands: LifecycleRequest[] = [];
  t.mock.method(globalThis, "fetch", async (endpoint: URL, init: RequestInit) => {
    assert.equal(endpoint.href, `${url}/_factory/outposts`);
    assert.equal(init.method, "POST");
    commands.push(JSON.parse(String(init.body)));
    return Response.json(commands.length === 1 ? { done: false, repo: "acme/api" } : { done: true });
  });

  await runLifecycle(url, key, prefix, "destroy");

  assert.equal(commands.length, 2);
  for (const command of commands) {
    assert.equal(command.action, "destroy");
    assert.equal(await verifyLifecycle(key, url, command), true);
    assert.equal(await verifyLifecycle(key, "https://another-router.example", command), false);
    assert.equal(await verifyLifecycle(key, url, { ...command, action: "adopt" }), false);
    assert.equal(await verifyLifecycle(key, url, { ...command, prefix: "other" }), false);
    const stale = { ...command, at: Date.now() - 600_000 };
    assert.equal(await verifyLifecycle(key, url, { ...stale, signature: await signLifecycle(key, url, stale) }), false);
  }
});

test("an upgrade adopts outposts by updating the existing cleanup record in place", async (t) => {
  const hub = await previousHub(t);

  await hub.upgrade();

  assert.deepEqual(hub.actions, ["adopt"]);
  assert.equal((await hub.record())?.lastOperation, "update");
});

test("a failed teardown keeps the cleanup record so the next attempt can finish", async (t) => {
  const hub = await previousHub(t);
  await hub.upgrade();

  await assert.rejects(hub.destroy(409), /ambiguous owner/);
  assert.ok(await hub.record());

  await hub.destroy(200);
  assert.deepEqual(hub.actions, ["adopt", "destroy", "destroy"]);
  assert.deepEqual(await hub.runtime.state.values(), []);
});

async function previousHub(t: TestContext) {
  const old = { AccountId: "acc", Prefix: prefix, Deployer: "deployer" };
  const Previous = defineResource<{
    Key: Omit<typeof old, "Deployer">; CreateParams: typeof old; UpdateParams: { Deployer: string }; ReadResult: {};
  }>({ type: "cloudflare/outposts/Workers", provider: "@notation/factory-cloudflare" }).defineSchema({
    AccountId: { propertyType: "param", presence: "required", immutable: true, secondaryKey: true, value: v.string() },
    Prefix: { propertyType: "param", presence: "required", immutable: true, primaryKey: true, value: v.string() },
    Deployer: { propertyType: "param", presence: "required", value: v.string() },
  }).defineOperations({
    create: async () => {}, read: async () => ({}), update: async () => {},
    delete: async () => assert.fail("the old prefix sweep must never run"),
  });
  const actions: string[] = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async (endpoint: URL, init: RequestInit) => {
    assert.equal(endpoint.href, `${url}/_factory/outposts`);
    actions.push(JSON.parse(String(init.body)).action);
    return status === 409 ? new Response("ambiguous owner", { status }) : Response.json({ done: true });
  });
  const runtime = new NodeDurableRuntime({ deployment: { app: "hub", stage: "dev" }, databasePath: ":memory:" });
  t.after(() => runtime.close());
  const id = "outposts:deployer-outposts";
  const run = async (operation: "previous" | "upgrade" | "destroy") => {
    const { resources } = await collectResourceGraph(() => {
      if (operation === "previous") new Previous(id, { config: old });
      else new OutpostWorkers(id, { config: { ...old, Router: url, SyncKey: key, DeployId: "deploy" } });
    });
    await runHoldingDeployment({
      runtime, resources, registry: createResourceRegistry([OutpostWorkers]), executionId: crypto.randomUUID(),
      ...(operation === "destroy" ? { workflowId: "destroy" as const } : { workflowId: "deploy" as const }),
    });
  };
  await run("previous");
  return {
    actions, runtime,
    record: () => runtime.state.get(id),
    upgrade: () => run("upgrade"),
    destroy(response: number) {
      status = response;
      return run("destroy");
    },
  };
}

test("the hub keeps the private deployer and the outpost store available until cleanup finishes", async (t) => {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
  t.after(() => {
    if (accountId) process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
    else delete process.env.CLOUDFLARE_ACCOUNT_ID;
  });
  const config = (await import("../../../examples/hub/notation.config.ts")).default;
  const { resources } = await collectResourceGraph(() => import("../../../examples/hub/factory.infra.ts"), {
    scope: { app: config.app, stage: config.defaultStage! },
  });
  const resource = (id: string) => resources.find((r) => r.id === id)!;
  const dependencies = (id: string, seen = new Set<string>()) => {
    for (const dep of resource(id).getDependencies()) {
      if (!seen.has(dep.id)) {
        seen.add(dep.id);
        dependencies(dep.id, seen);
      }
    }
    return seen;
  };
  const marker = "outposts:deployer-outposts";
  assert.ok(dependencies("router-sync").has(marker));
  const required = dependencies(marker);
  for (const id of ["worker:deployer", "worker:router", "router-kv", "container:deployer-deployment",
    "worker:deployer-outpost-state", "artifacts:deployer-outposts", "secret:deployer-builds-token",
    "secret:deployer-outpost-state-token", "kv-json:deployer-outpost-settings"]) assert.ok(required.has(id), id);
  assert.equal(resource("worker:deployer:subdomain"), undefined);
  assert.equal(resource("container:deployer-deployment").config.MaxInstances, 1);
  assert.ok(resource("worker:deployer-outpost-state:subdomain"));
});
