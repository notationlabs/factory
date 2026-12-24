import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import cursor from "./runner.ts";

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("parse reads the result, and reports no stats, since the CLI's output has none", () => {
  const output = cursor.parse(
    lines({ type: "system", subtype: "init", model: "Composer 2.5", session_id: "s1" }, { type: "result", result: "done", session_id: "s1" }),
  );
  assert.deepEqual(output, { result: "done", isError: undefined, sessionId: "s1", stats: {} });
  assert.deepEqual(cursor.parse(lines({ type: "result", result: "done" }))?.stats, {});
});

test("interactive opens the CLI's interface on the session, with the agent's model, mode and settings", async () => {
  const configDir = mkdtempSync(join(tmpdir(), "cursor-"));
  const context = { cwd: "/w", dataDir: "/data", configDir };
  const config = () => JSON.parse(readFileSync(join(configDir, "cli-config.json"), "utf8"));
  assert.deepEqual(await cursor.interactive?.("s1", { id: "coder", runtime: "cursor" }, context), { argv: ["agent", "--resume", "s1"] });
  assert.deepEqual(config().attribution, { attributeCommitsToAgent: false, attributePRsToAgent: false });
  const settings = { editor: { vimMode: true }, attribution: { attributePRsToAgent: true } };
  const agent = { id: "coder", runtime: "cursor", model: "gpt-5", mode: "plan", settings };
  assert.deepEqual(await cursor.interactive?.("s1", agent, context), { argv: ["agent", "--resume", "s1", "--model", "gpt-5", "--mode", "plan"] });
  assert.deepEqual(config().editor, { vimMode: true });
  assert.deepEqual(config().attribution, { attributeCommitsToAgent: false, attributePRsToAgent: true });
});
