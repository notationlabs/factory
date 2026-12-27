import assert from "node:assert/strict";
import { test } from "node:test";
import type { OutpostConfig } from "../contracts/outpost.ts";
import { type CheckHub, checkOutpost } from "./check.ts";

test("a deploy goes on, with a warning, when a job can't create issues in a repo", async () => {
  const job = { channel: "issues", event: "issues", match: { labels: ["build"], from: {}, actions: ["opened"] }, container: "dev", secrets: [], issueRepos: ["acme/docs"] };
  const outpost = { channels: { issues: { provider: "github", connection: "gh", scope: "acme/api" } }, jobs: { change: job } } as unknown as OutpostConfig;
  const asked: unknown[] = [];
  const check = (issueRepos: CheckHub["codeHost"]["issueRepos"], problem?: { error: string; fix?: string }) => checkOutpost("acme/api", outpost, {
    connections: ["github/gh"],
    codeHost: {
      provider: "github", connection: "gh", issueRepos,
      channel: { checkToken: async (repo, permissions) => repo === "acme/docs" ? (asked.push(permissions), problem) : undefined },
    },
    tokenProvider: () => { throw new Error("none"); },
  });
  const allowed = [{ repo: "acme/docs", from: [{ owner: "acme" }] }];
  assert.deepEqual(await check(allowed), { warnings: [] });
  assert.deepEqual(asked, [{ issues: "write" }]);
  assert.deepEqual(await check(allowed, { error: "The App isn't installed.", fix: "https://fix.test" }), {
    warnings: ["The job change can't create issues in acme/docs. The App isn't installed. https://fix.test"],
  });
  assert.deepEqual(await check(undefined), {
    warnings: ["The job change can't create issues in acme/docs. Add it to the issueRepos of the hub's code host, from acme/api."],
  });
});
