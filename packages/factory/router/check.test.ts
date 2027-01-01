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

test("a stop that no event can reach gives one warning", async () => {
  const from = {};
  const job = (channel: string) => ({
    channel: "issues", event: "issues", match: { labels: ["build"], from, actions: ["opened"] }, container: "dev", secrets: [], durable: true, stop: { channel, event: "any", match: { from } },
  });
  const github = { provider: "github", connection: "gh", scope: "acme/api" };
  const warnings = async (channel: string) => (await checkOutpost("acme/api", {
    channels: { issues: github, other: { ...github, scope: "acme/other" }, chat: { provider: "slack", connection: "gone", scope: "C1" } }, jobs: { change: job(channel) },
  } as unknown as OutpostConfig, {
    connections: ["github/gh"], codeHost: { provider: "github", connection: "gh", channel: { checkToken: async () => undefined } },
    tokenProvider: () => { throw new Error("none"); },
  })).warnings;
  assert.deepEqual(await warnings("issues"), []);
  assert.deepEqual((await warnings("chat")), ["No event can stop the job change, since stop takes only events on a GitHub issue."]);
  assert.match((await warnings("other")).join(), /^No event can stop the job change, since its channel other is for acme\/other/);
});
