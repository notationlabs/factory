import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { TokenProvider } from "@notation/factory";
import { collectResourceGraph } from "@notation/resource";
import { sources } from "@notation/std/resources";
import * as cloudflare from "./index.ts";

const collect = (declare: (router: cloudflare.Router) => void) => {
  process.env.CLOUDFLARE_ACCOUNT_ID ??= "acc";
  return collectResourceGraph(() => declare(new cloudflare.Router("router", { vault: new cloudflare.Vault("vault") })), {
    scope: { app: "factory", stage: "test" },
  });
};

test("a token provider is a private Worker with its own secrets, which the router's config names", async () => {
  const module = join(mkdtempSync(join(tmpdir(), "token-provider-")), "npm.ts");
  writeFileSync(module, 'export const tokenProvider = () => ({ token: async () => "minted-by-npm" });');
  const entries: unknown[] = [];
  const { resources } = await collect((router) => {
    router.store.contribute = (({ tokenProviders }: { tokenProviders?: unknown }) => void entries.push(tokenProviders)) as typeof router.store.contribute;
    const { credentials } = new sources.Env("npm-admin", { config: { key: "NPM_ADMIN" } });
    new TokenProvider("npm", { router, module: pathToFileURL(module), allowedRepos: [{ owner: "acme" }], secrets: { ADMIN: credentials.value } });
  });
  assert.deepEqual(entries, [{ npm: { binding: "TOKENS_NPM" } }, { npm: { allowedRepos: [{ owner: "acme" }] } }]);
  const byId = new Map(resources.map((r) => [r.declaredId, r]));
  assert.ok(byId.has("worker:router-tokens-npm"));
  assert.ok([...byId.keys()].some((id) => id.includes("npm-ADMIN")), "the vault has the secret");
  assert.ok(byId.get("worker:router")!.getDependencies().some(({ declaredId }) => declaredId === "worker:router-tokens-npm"));
  // Bundles the Worker with the hub's module.
  await byId.get("bundle:router-tokens-npm")!.getParams();
});

test("a token provider needs allowedRepos", async () => {
  await assert.rejects(
    collect((router) => void new TokenProvider("npm", { router, module: "/hub/npm.ts", allowedRepos: [] })),
    /npm has no allowedRepos/,
  );
});
