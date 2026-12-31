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

test("parse returns the last message when a later turn has no text, and counts every turn", () => {
  const init = { type: "system", subtype: "init", model: "claude-opus-5-5", claude_code_version: "2.1.357", session_id: "s1" };
  const output = claude.parse(
    lines(
      init,
      { type: "result", result: "Waiting for the review.", session_id: "s1", num_turns: 5, total_cost_usd: 0.5 },
      init,
      { type: "result", result: "Opened the pull request.", session_id: "s1", num_turns: 3, total_cost_usd: 0.7 },
      init,
      { type: "result", result: "", session_id: "s1", num_turns: 1, total_cost_usd: 0.8 },
    ),
  );
  assert.deepEqual(output, {
    result: "Opened the pull request.",
    earlier: true,
    isError: undefined,
    sessionId: "s1",
    stats: { version: "2.1.357", turns: 9, costUsd: 0.8 },
  });
});

test("parse returns the last result's error, and an earlier error that no message follows", () => {
  const done = { type: "result", result: "done", is_error: false };
  const failed = { type: "result", result: "API Error", is_error: true };
  assert.equal(claude.parse(lines(done, failed))?.isError, true);
  assert.equal(claude.parse(lines(done, { type: "result", subtype: "error_during_execution", is_error: true }))?.isError, true);
  assert.equal(claude.parse(lines(failed, { type: "result", result: "", is_error: false }))?.isError, true);
  assert.equal(claude.parse(lines(failed, done))?.isError, false);
  assert.equal(claude.parse(lines({ type: "result", result: "" }))?.result, "");
});

test("finished waits for background work, and for the turn that follows it", () => {
  const init = { type: "system", subtype: "init" };
  const tasks = (...tasks: unknown[]) => ({ type: "system", subtype: "background_tasks_changed", tasks });
  const result = { type: "result", result: "done" };
  const finished = claude.finished!();
  const events = [init, tasks({ task_id: "b1" }), result, tasks(), init, { type: "assistant" }, result, { type: "keep_alive" }];
  assert.deepEqual(events.map((e) => finished(lines(e))), [false, false, false, true, false, false, true, true]);
  // Each run has its own state.
  assert.equal(claude.finished!()(lines({ type: "assistant" })), false);
});

const context = { cwd: "/w", dataDir: "/data", configDir: mkdtempSync(join(tmpdir(), "claude-config-")) };

test("interactive opens the CLI's interface on the session, with the agent's model, effort, settings and own system prompt", async () => {
  assert.deepEqual(await claude.interactive?.("s1", { id: "coder", runtime: "claude" }, context), {
    argv: ["claude", "--resume", "s1", "--system-prompt-snapshot", "off", "--settings", '{"attribution":{"commit":"","pr":""}}'],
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
      '{"theme":"dark","attribution":{"commit":"","pr":""}}',
    ],
  });
});

test("the agent's settings can turn Claude Code's attribution back on", async () => {
  const settingsFor = async (settings: object) => {
    const { argv } = (await claude.interactive?.("s1", { id: "coder", runtime: "claude", settings }, context))!;
    return JSON.parse(argv.at(-1)!);
  };
  assert.deepEqual(await settingsFor({ includeCoAuthoredBy: true }), { includeCoAuthoredBy: true });
  assert.deepEqual(await settingsFor({ attribution: { pr: "By Claude" } }), { attribution: { commit: "", pr: "By Claude" } });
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
    theme: "auto",
    projects: { "/w": { hasTrustDialogAccepted: true } },
  });
});

const compactCall = (focus?: string) =>
  claude.compact!(
    { agent: { id: "coder", runtime: "claude" } } as Parameters<NonNullable<typeof claude.compact>>[0],
    { cwd: "/w", prompt: "", systemPrompt: "", dataDir: "/data", configDir: "/c" },
    "s1",
    focus,
  );

test("compact resumes the session with /compact, and reads the sizes from the compact_boundary event", async () => {
  const call = await compactCall("keep the plan");
  assert.equal(call.input, "/compact keep the plan");
  assert.deepEqual(call.args.slice(-2), ["--resume", "s1"]);
  assert.equal((await compactCall()).input, "/compact");
  const result = { type: "result", result: "", session_id: "s1", num_turns: 0, total_cost_usd: 0.1 };
  const boundary = { type: "system", subtype: "compact_boundary", session_id: "s1", compact_metadata: { trigger: "manual", pre_tokens: 20_367, post_tokens: 3990 } };
  const output = call.parse(lines({ type: "system", subtype: "status", compact_result: "success" }, boundary, result));
  assert.equal(output!.sessionId, "s1");
  assert.deepEqual(output!.stats, { costUsd: 0.1 });
  assert.deepEqual(output!.compaction, { before: 20_367, after: 3990, note: "The new size leaves out the system prompt and the tools." });
});

test("compact says why the session wasn't compacted", async () => {
  const call = await compactCall();
  const short = call.parse(lines({ type: "result", result: "Not enough messages to compact.", session_id: "s1" }));
  assert.equal(short!.compaction, undefined);
  assert.equal(short!.isError, undefined);
  assert.equal(short!.result, "Not enough messages to compact.");
  const failed = call.parse(lines({ type: "system", subtype: "status", compact_result: "failed", compact_error: "it broke" }, { type: "result", result: "" }));
  assert.equal(failed!.isError, true);
  assert.equal(failed!.result, "it broke");
});

test("only a failed turn with a usage rejection exhausts the account", () => {
  const result = { type: "result", is_error: true, api_error: "usage_limit_reached", api_error_status: 429 };
  for (const rateLimitType of ["five_hour", "seven_day"]) {
    const info = { status: "rejected", rateLimitType, resetsAt: 1798692592 };
    const event = { type: "rate_limit_event", rate_limit_info: info };
    const assistant = { type: "assistant", error: "rate_limit", api_error_params: { rate_limit_info: info } };
    assert.deepEqual(claude.parse(lines(event, assistant, result))?.usageLimit, { resetsAt: 1798692592000 });
    assert.deepEqual(claude.parse(lines(event, { type: "result", is_error: true }))?.usageLimit, { resetsAt: 1798692592000 });
    assert.equal(claude.parse(lines(event, result, { type: "result", is_error: true }))?.usageLimit, undefined);
    assert.equal(claude.parse(lines(event, { type: "result", result: "done" }))?.usageLimit, undefined);
    assert.equal(claude.parse(lines(event, { ...result, api_error: "authentication_error" }))?.usageLimit, undefined);
  }
  assert.deepEqual(claude.parse(lines(result))?.usageLimit, {});
  assert.equal(claude.parse(lines({ type: "system", subtype: "api_retry", error_status: 429 },
    { type: "result", is_error: true, result: "You've hit your 5-hour limit" }))?.usageLimit, undefined);
});
