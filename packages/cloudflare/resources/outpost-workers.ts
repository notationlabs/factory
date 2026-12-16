import { defineResource } from "@notation/resource";
import * as v from "valibot";
import { runLifecycle } from "../lib/outpost-workers.ts";

type LifecycleParams = { Deployer: string; Router: string; SyncKey: string; DeployId: string };
type OutpostWorkersApi = {
  Key: { AccountId: string; Prefix: string };
  CreateParams: { AccountId: string; Prefix: string } & LifecycleParams;
  UpdateParams: LifecycleParams;
  ReadResult: {};
};

/** Keep the original hub resource and key so upgrading a hub never orphans its cleanup record. */
export const OutpostWorkers = defineResource<OutpostWorkersApi>({
  type: "cloudflare/outposts/Workers",
  provider: "@notation/factory-cloudflare",
})
  .defineSchema({
    AccountId: { propertyType: "param", presence: "required", immutable: true, secondaryKey: true, value: v.string() },
    Prefix: { propertyType: "param", presence: "required", immutable: true, primaryKey: true, value: v.string() },
    Deployer: { propertyType: "param", presence: "required", value: v.string() },
    Router: { propertyType: "param", presence: "required", value: v.string() },
    SyncKey: { propertyType: "param", presence: "required", sensitive: true, value: v.string() },
    DeployId: { propertyType: "param", presence: "required", value: v.string() },
  } as const)
  .defineOperations({
    create: async ({ Router, SyncKey, Prefix }) => runLifecycle(Router, SyncKey, Prefix, "adopt"),
    read: async () => ({}),
    update: async (_key, _patch, { Router, SyncKey, Prefix }) => runLifecycle(Router, SyncKey, Prefix, "adopt"),
    delete: async ({ Prefix }, { Router, SyncKey }) => {
      if (!Router || !SyncKey) throw new Error("Upgrade the hub and adopt its outposts before tearing it down.");
      await runLifecycle(Router, SyncKey, Prefix, "destroy");
    },
  });
