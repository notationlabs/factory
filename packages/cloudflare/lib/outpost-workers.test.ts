import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createResourceRegistry, NodeDurableRuntime, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph, defineResource } from "@notation/resource";
import * as v from "valibot";
import { OutpostWorkers } from "../resources/outpost-workers.ts";
import { deleteNamespace } from "./deployment/artifacts.ts";
import { type LifecycleRequest, repairOutpost, runLifecycle, signLifecycle, verifyLifecycle } from "./outpost-workers.ts";

const url = "https://router.example";
const key = "test-sync-key";
const prefix = "hub--dev--outpost";

test("the router only forwards a signed repair for the exact repo and resource IDs", async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "cloudflare:workers") return next(specifier, context);
      return { shortCircuit: true, url: "data:text/javascript,export class DurableObject {} export class WorkerEntrypoint {}" };
    },
  });
  const { default: router } = await import("../workers/router.ts").finally(() => hooks.deregister());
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
    changed.repair.repoId = "replacement";
    assert.equal((await send(new Request(endpoint, { ...init, body: JSON.stringify(changed) }))).status, 403);
    return send(new Request(endpoint, init));
  });
  await repairOutpost(url, key, prefix, { kind: "repo", repo: "owner/repo", worker: "worker", container: "dev", repoId: "original" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.action, "repair");
});

test("namespace cleanup waits for asynchronous repo deletion and never removes an untracked repo", async (t) => {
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

test("a malformed inventory response cannot authorize namespace deletion", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    return new Response("unexpected gateway response");
  });
  await assert.rejects(deleteNamespace("fake", "acc", "namespace"), /Invalid Cloudflare response/);
});

test("the hub signs each teardown step for this router, prefix, action and time", async (t) => {
  const seen: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (endpoint: URL, init: RequestInit) => {
    assert.equal(endpoint.href, `${url}/_factory/outposts`);
    assert.equal(init.method, "POST");
    const command = JSON.parse(String(init.body));
    assert.equal(await verifyLifecycle(key, url, command), true);
    assert.equal(await verifyLifecycle(key, "https://another-router.example", command), false);
    assert.equal(await verifyLifecycle(key, url, { ...command, action: "adopt" }), false);
    assert.equal(await verifyLifecycle(key, url, { ...command, prefix: "other" }), false);
    const stale = { ...command, at: Date.now() - 600_000 };
    assert.equal(await verifyLifecycle(key, url, { ...stale, signature: await signLifecycle(key, url, stale) }), false);
    seen.push(command);
    return Response.json(seen.length === 2 ? { done: true } : { done: false, repo: "acme/api" });
  });
  await runLifecycle(url, key, prefix, "destroy");
  assert.equal(seen.length, 2);
});

test("upgrading an existing hub updates its cleanup record in place and leaves it on failed teardown", async (t) => {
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
  let fail = false;
  t.mock.method(globalThis, "fetch", async (endpoint: URL, init: RequestInit) => {
    assert.equal(endpoint.href, `${url}/_factory/outposts`);
    actions.push(JSON.parse(String(init.body)).action);
    return fail ? new Response("ambiguous owner", { status: 409 }) : Response.json({ done: true });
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
  await run("upgrade");
  assert.deepEqual(actions, ["adopt"]);
  assert.equal((await runtime.state.get(id))?.lastOperation, "update");
  fail = true;
  await assert.rejects(run("destroy"));
  assert.ok(await runtime.state.get(id));
  fail = false;
  await run("destroy");
  assert.deepEqual(actions, ["adopt", "destroy", "destroy"]);
  assert.deepEqual(await runtime.state.values(), []);
});

test("the existing hub keeps its state and drains outposts before losing the private deployer and its dependencies", async (t) => {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
  t.after(() => {
    if (accountId) process.env.CLOUDFLARE_ACCOUNT_ID = accountId;
    else delete process.env.CLOUDFLARE_ACCOUNT_ID;
  });
  const config = (await import("../../../examples/hub/notation.config.ts")).default;
  assert.equal(config.state, "sqlite");
  const { resources } = await collectResourceGraph(() => import("../../../examples/hub/factory.infra.ts"), {
    scope: { app: "factory", stage: "test" },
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
