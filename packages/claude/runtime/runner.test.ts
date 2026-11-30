import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import claude from "./runner.ts";

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("parse reads the run's stats from the init event, the main session's last message and the result", () => {
  const output = claude.parse(
    lines(
      { type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.332", session_id: "s1" },
      { type: "assistant", parent_tool_use_id: null, message: { content: [], usage: { input_tokens: 10, output_tokens: 5 } } },
      { type: "assistant", parent_tool_use_id: "t1", message: { content: [], usage: { input_tokens: 99_000 } } },
      {
        type: "assistant",
        parent_tool_use_id: null,
        message: { content: [], usage: { input_tokens: 2, cache_read_input_tokens: 70_000, cache_creation_input_tokens: 5_000, output_tokens: 998 } },
      },
      {
        type: "result",
        result: "done",
        session_id: "s1",
        num_turns: 18,
        total_cost_usd: 0.84,
        modelUsage: { "claude-haiku-4-5": { contextWindow: 100 }, "claude-opus-5-5": { contextWindow: 200_000 } },
      },
    ),
  );
  assert.deepEqual(output, {
    result: "done",
    isError: undefined,
    sessionId: "s1",
    stats: { version: "2.1.332", contextUsed: 76_000, contextWindow: 200_000, turns: 18, costUsd: 0.84 },
  });
});

test("parse leaves out the stats that the output doesn't have", () => {
  assert.deepEqual(claude.parse(lines({ type: "result", result: "done", session_id: "s1" }))?.stats, {});
});

const context = { cwd: "/w", dataDir: "/data", configDir: mkdtempSync(join(tmpdir(), "claude-config-")) };

test("interactive opens the CLI's interface on the session, with the agent's model, effort, settings and own system prompt", async () => {
  assert.deepEqual(await claude.interactive?.("s1", { id: "coder", runtime: "claude" }, context), {
    argv: ["claude", "--resume", "s1", "--system-prompt-snapshot", "off"],
  });
  const agent = { id: "coder", runtime: "claude", model: "opus", effort: "high", settings: { theme: "dark" } };
  assert.deepEqual(await claude.interactive?.("s1", agent, { ...context, systemPrompt: "Be brief." }), {
    argv: [
      "claude",
      "--resume",
      "s1",
      "--model",
      "opus",
      "--effort",
      "high",
      "--system-prompt-snapshot",
      "off",
      "--append-system-prompt",
      "Be brief.",
      "--settings",
      '{"theme":"dark"}',
    ],
  });
});

test("interactive marks onboarding as done and the worktree as trusted, and keeps the config's other entries", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "claude-config-"));
  const file = join(configDir, ".claude.json");
  writeFileSync(file, JSON.stringify({ theme: "light", userID: "u1", projects: { "/w": { allowedTools: ["Bash"] }, "/other": {} } }));
  await claude.interactive?.("s1", { id: "coder", runtime: "claude" }, { ...context, configDir });
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    theme: "light",
    userID: "u1",
    hasCompletedOnboarding: true,
    projects: { "/w": { allowedTools: ["Bash"], hasTrustDialogAccepted: true }, "/other": {} },
  });
  // A container that has slept has no file.
  const fresh = mkdtempSync(join(tmpdir(), "claude-config-"));
  await claude.interactive?.("s1", { id: "coder", runtime: "claude" }, { ...context, configDir: fresh });
  assert.deepEqual(JSON.parse(readFileSync(join(fresh, ".claude.json"), "utf8")), {
    hasCompletedOnboarding: true,
    theme: "dark",
    projects: { "/w": { hasTrustDialogAccepted: true } },
  });
});
