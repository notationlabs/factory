import assert from "node:assert/strict";
import { test } from "node:test";
import { collectResourceGraph } from "@notation/resource";
import { Deployer, Router, Vault } from "./index.ts";

test("the router's service reads its config and its root key from shared variables of the same project", async () => {
  let router!: Router;
  const { resources } = await collectResourceGraph(async () => {
    const vault = new Vault("vault");
    router = new Router("router", { vault });
    new Deployer("deployer", { router, vault });
  });
  const names = (type: string) => resources.filter((r) => r.type === type).map((r) => (r.config as { name: string }).name);
  const shared = [...names("railway/variables/SealedVariable"), ...names("railway/router/RouterConfig")];
  assert.equal(shared.length, 3);
  assert.equal(new Set(shared).size, 3);
  assert.equal(router.store.dependencies.project, router.project);
});
