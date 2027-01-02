import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { sqlite } from "@notation/core/config";
import { collectResourceGraph, resolveOutputRefs } from "@notation/resource";
import { sources } from "@notation/std/resources";
import * as cloudflare from "./index.ts";

/** The `state` setting that the deployer's Worker reads, for a router at hub.acme.workers.dev. */
const stateSetting = async (store: { name: string } | { url: string } | undefined) => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  const { resources } = await collectResourceGraph(
    () => {
      const vault = new cloudflare.Vault("vault");
      const router = new cloudflare.Router("router", { vault });
      // The deployer reads only the code host's runner module.
      router.codeHost = { runner: "" } as typeof router.codeHost;
      const { credentials } = new sources.Env("state-token", { config: { key: "NOTATION_STATE_TOKEN" } });
      const token = vault.secret({ id: "state-token", value: credentials.value });
      new cloudflare.Deployer("deployer", { router, vault, state: store ? { ...store, token } : sqlite() });
    },
    { scope: { app: "factory", stage: "test" } },
  );
  const settings = resources.find(({ id }) => id.includes("deployer-outpost-settings"))!;
  const { state } = (settings.config as { Value: { state: unknown } }).Value;
  return resolveOutputRefs(state, () => ({ known: true, value: "https://hub.acme.workers.dev" }));
};

test("the deployer finds a state store by name on the router's workers.dev domain, or by URL", async () => {
  assert.deepEqual(await stateSetting({ name: "my-state" }), { url: "https://my-state.acme.workers.dev" });
  assert.deepEqual(await stateSetting({ url: "https://state.example.com/" }), { url: "https://state.example.com" });
  assert.equal(await stateSetting(undefined), "sqlite");
});

test("the deployer's Worker gets the settings of containers as a binding, since KV can return old ones", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  const { resources } = await collectResourceGraph(
    () => {
      const vault = new cloudflare.Vault("vault");
      const router = new cloudflare.Router("router", { vault });
      router.codeHost = { runner: "" } as typeof router.codeHost;
      new cloudflare.Deployer("deployer", { router, vault, state: sqlite(), maxInstances: 15, sleepAfter: "30s", regions: ["WEUR"] });
    },
    { scope: { app: "factory", stage: "test" } },
  );
  const settings = resources.find(({ id }) => id.includes("deployer-outpost-settings"))!;
  const { Value: inKv } = settings.config as { Value: Record<string, unknown> };
  assert.ok(!("maxInstances" in inKv) && !("sleepAfter" in inKv));
  const worker = resources.find(({ id }) => id.endsWith("cloudflare:worker:deployer"))!;
  const bindings = inspect(worker.config, { depth: 10 });
  assert.match(bindings, /OUTPOST_CONTAINERS/);
  assert.match(bindings, /maxInstances\W+15/);
});

test("the router's sync waits for the deployer's settings and Worker, since the deploys it starts read them", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  const { resources } = await collectResourceGraph(
    () => {
      const vault = new cloudflare.Vault("vault");
      const router = new cloudflare.Router("router", { vault });
      router.codeHost = { runner: "" } as typeof router.codeHost;
      new cloudflare.Deployer("deployer", { router, vault, state: sqlite() });
    },
    { scope: { app: "factory", stage: "test" } },
  );
  const byId = new Map(resources.map((r) => [r.id, r]));
  const sync = resources.find(({ id }) => id.endsWith("router-sync"))!;
  // Every resource that the sync waits for, directly or not.
  const waits = new Set<string>();
  const visit = (r: (typeof resources)[number]) => {
    for (const dep of r.getDependencies()) {
      if (waits.has(dep.id)) continue;
      waits.add(dep.id);
      visit(byId.get(dep.id) ?? dep);
    }
  };
  visit(sync);
  assert.ok([...waits].some((id) => id.includes("deployer-outpost-settings")));
  assert.ok([...waits].some((id) => id.includes("deployer") && /script/i.test(byId.get(id)?.type ?? "")));
});

test("the deployer's Worker gets the Sprites token only if the hub runs containers as Sprites", async () => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  const bindings = async (withSprites: boolean) => {
    const { resources } = await collectResourceGraph(
      () => {
        const vault = new cloudflare.Vault("vault");
        const router = new cloudflare.Router("router", { vault });
        router.codeHost = { runner: "" } as typeof router.codeHost;
        const { credentials } = new sources.Env("sprites-token", { config: { key: "SPRITES_TOKEN" } });
        const token = vault.secret({ id: "sprites-token", value: credentials.value });
        new cloudflare.Deployer("deployer", {
          router,
          vault,
          state: sqlite(),
          ...(withSprites && { sprites: { token, containers: [{ owner: "acme", repo: "api", container: "dev" }] } }),
        });
      },
      { scope: { app: "factory", stage: "test" } },
    );
    return inspect(resources.find(({ id }) => id.endsWith("cloudflare:worker:deployer"))!.config, { depth: 10 });
  };
  assert.match(await bindings(true), /SPRITES_TOKEN/);
  assert.match(await bindings(true), /acme\/api/);
  assert.doesNotMatch(await bindings(false), /SPRITES_TOKEN/);
});
