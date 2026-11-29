import assert from "node:assert/strict";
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
    stats: { modelName: "Opus 5.5", version: "2.1.332", contextUsed: 76_000, contextWindow: 200_000, turns: 18, costUsd: 0.84 },
  });
});

test("parse leaves out the stats that the output doesn't have", () => {
  assert.deepEqual(claude.parse(lines({ type: "result", result: "done", session_id: "s1" }))?.stats, {});
  const dated = claude.parse(lines({ type: "system", subtype: "init", model: "claude-sonnet-4-5-20250929" }, { type: "result", result: "x" }));
  assert.deepEqual(dated?.stats, { modelName: "Sonnet 4.5" });
  const other = claude.parse(lines({ type: "system", subtype: "init", model: "opusplan" }, { type: "result", result: "x" }));
  assert.deepEqual(other?.stats, {});
});

const context = { cwd: "/w", dataDir: "/data", configDir: "/c" };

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
