import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import droid from "./runner.ts";

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("parse reads the run's turns from the completion event", () => {
  const output = droid.parse(lines({ type: "system", subtype: "init", model: "m" }, { type: "completion", finalText: "done", numTurns: 4, session_id: "s1" }));
  assert.deepEqual(output, { result: "done", sessionId: "s1", stats: { turns: 4 } });
  assert.deepEqual(droid.parse(lines({ type: "completion", finalText: "done" }))?.stats, {});
});

test("interactive opens the CLI's interface on the session, with the agent's autonomy, settings and own system prompt", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "droid-"));
  const context = { cwd: "/w", dataDir, configDir: join(dataDir, "c") };
  assert.deepEqual(await droid.interactive?.("s1", { id: "coder", runtime: "droid" }, context), { argv: ["droid", "--resume", "s1"] });
  const agent = { id: "coder", runtime: "droid", model: "m", autonomy: "high", settings: { a: 1 } };
  const settings = join(dataDir, "agents", "coder", "settings.json");
  assert.deepEqual(await droid.interactive?.("s1", agent, { ...context, systemPrompt: "Be brief." }), {
    argv: ["droid", "--resume", "s1", "--auto", "high", "--append-system-prompt", "Be brief.", "--settings", settings],
  });
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { a: 1 });
});
