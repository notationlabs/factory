import assert from "node:assert/strict";
import { test } from "node:test";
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
