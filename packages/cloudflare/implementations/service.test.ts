import assert from "node:assert/strict";
import { test } from "node:test";
import { worker } from "@notation/cloudflare/workers";
import { collectResourceGraph } from "@notation/resource";
import * as cloudflare from "./index.ts";
import { workerBundle } from "./code.ts";

/** What a service adds to the router's config, and the ids of the hub's resources. */
const declare = async (events?: boolean) => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  const services: unknown[] = [];
  const { resources } = await collectResourceGraph(
    () => {
      const router = new cloudflare.Router("router", { vault: new cloudflare.Vault("vault") });
      router.store.contribute = ((values: { services?: unknown }) => void services.push(values.services)) as typeof router.store.contribute;
      const drafts = worker({ id: "drafts", compatibilityDate: "2026-10-12", code: workerBundle("drafts", "router"), url: false, bindings: () => ({}) });
      new cloudflare.Service("drafts", { router, worker: drafts, events });
    },
    { scope: { app: "factory", stage: "test" } },
  );
  return { services, ids: resources.map(({ id }) => id) };
};

test("a service that asks for events gets a key of its own, and the router's config names it", async () => {
  const { services, ids } = await declare(true);
  assert.deepEqual(services, [{ drafts: { binding: "SERVICE_DRAFTS", key: "EVENTS_KEY_DRAFTS" } }]);
  assert.ok(ids.some((id) => id.includes("drafts-events-key")));
});

test("a service that doesn't ask for events gets no key", async () => {
  const { services, ids } = await declare();
  assert.deepEqual(services, []);
  assert.ok(!ids.some((id) => id.includes("events-key")));
});
