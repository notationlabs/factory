import assert from "node:assert/strict";
import { test } from "node:test";
import type { OutpostConfig } from "@notation/factory/router";
import { lackingApps } from "./needs.ts";

const trigger = (channel: string, event: string, from: unknown = { kind: "collaborators" }) => ({
  channel,
  event,
  match: { from },
  agent: "coder",
  container: "dev",
});

const outpost: OutpostConfig = {
  channels: {
    issues: { provider: "github", connection: "gh", scope: "acme/api" },
    other: { provider: "github", connection: "second", scope: "acme/api" },
  },
  containers: {},
  policies: { code: { provider: "github", permissions: { contents: "write", workflows: "write" } }, db: { provider: "aws" } },
  agents: {},
  triggers: { mention: trigger("issues", "issue_comment"), opened: trigger("issues", "issues") },
};

const app = {
  permissions: { contents: "write", issues: "write", actions_variables: "write", checks: "write", workflows: "write" },
  events: ["issues", "issue_comment", "push"],
};

test("an App with what the outpost needs lacks nothing, and write includes read", () => {
  assert.deepEqual(lackingApps(outpost, { gh: app }), {});
});

test("an App lacks its triggers' events, its policies' permissions, and what a deploy needs", () => {
  assert.deepEqual(lackingApps(outpost, { gh: { permissions: { contents: "write", issues: "read", checks: "write" }, events: ["issues"] } }), {
    gh: {
      permissions: [["issues", "write"], ["actions_variables", "write"], ["workflows", "write"]],
      events: ["issue_comment", "push"],
    },
  });
});

test("a trigger for a team needs the App to read the org's members", () => {
  const team = { ...outpost, triggers: { mention: trigger("issues", "issue_comment", [{ kind: "team", slug: "acme/core" }]) } };
  assert.deepEqual(lackingApps(team, { gh: app }), { gh: { permissions: [["members", "read"]], events: [] } });
});

test("with several Apps, only one needs what the code host needs", () => {
  const second = { permissions: { issues: "write" }, events: ["issues"] };
  assert.deepEqual(lackingApps(outpost, { second, gh: app }), {});
  const { workflows, ...permissions } = app.permissions;
  assert.deepEqual(lackingApps(outpost, { second, gh: { ...app, permissions } }), {
    gh: { permissions: [["workflows", "write"]], events: [] },
  });
});

test("jobs require issue events and pull request writes even without any triggers or policies", () => {
  const jobs = {
    resource: {
      channel: "issues", event: "issues", match: { from: { kind: "team" }, labels: ["new"], actions: ["opened"] },
      container: "dev", secrets: [],
    },
  };
  const pause = { channel: "issues", event: "issue_comment", match: { from: { kind: "team" } } };
  const paused = { ...outpost, triggers: {}, policies: {}, jobs: { resource: { ...jobs.resource, match: { ...jobs.resource.match, from: {} }, pause } } };
  assert.deepEqual(lackingApps(paused, { gh: { ...app, events: ["push", "issues"] } }), {
    gh: { permissions: [["pull_requests", "write"], ["members", "read"]], events: ["issue_comment"] },
  });
  const config = { ...outpost, jobs, triggers: {}, policies: {} };
  assert.deepEqual(lackingApps(config, { gh: { ...app, events: ["push"] } }), {
    gh: { permissions: [["pull_requests", "write"], ["members", "read"]], events: ["issues"] },
  });
});
