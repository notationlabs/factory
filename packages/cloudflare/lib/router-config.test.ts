import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { RouterConfigSchema } from "./router-config.ts";

test("the router's config keeps where jobs can create issues", () => {
  const codeHost = { provider: "github", connection: "gh", allow: [{ owner: "acme" }], issueRepos: [{ repo: "acme/docs", from: [{ owner: "acme", repo: "api" }] }] };
  assert.deepEqual(v.parse(RouterConfigSchema, { codeHost }), { codeHost });
});
