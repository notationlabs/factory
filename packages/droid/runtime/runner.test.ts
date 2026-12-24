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
  const settings = join(dataDir, "agents", "coder", "settings.json");
  assert.deepEqual(await droid.interactive?.("s1", { id: "coder", runtime: "droid" }, context), {
    argv: ["droid", "--resume", "s1", "--settings", settings],
  });
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { includeCoAuthoredByDroid: false });
  const agent = { id: "coder", runtime: "droid", model: "m", autonomy: "high", settings: { a: 1, includeCoAuthoredByDroid: true } };
  assert.deepEqual(await droid.interactive?.("s1", agent, { ...context, systemPrompt: "Be brief." }), {
    argv: ["droid", "--resume", "s1", "--auto", "high", "--append-system-prompt", "Be brief.", "--settings", settings],
  });
  assert.deepEqual(JSON.parse(readFileSync(settings, "utf8")), { a: 1, includeCoAuthoredByDroid: true });
});

const compactCall = (focus?: string) =>
  droid.compact!(
    { agent: { id: "triager", runtime: "droid" } } as Parameters<NonNullable<typeof droid.compact>>[0],
    { cwd: "/w", prompt: "", systemPrompt: "", dataDir: mkdtempSync(join(tmpdir(), "droid-")), configDir: "/c" },
    "s1",
    focus,
  );
const response = (id: string, body: object) => JSON.stringify({ jsonrpc: "2.0", type: "response", id, ...body });

test("compact loads the session, and asks for its size before and after it compacts it", async () => {
  const call = await compactCall("keep the plan");
  assert.equal(JSON.parse(call.input).method, "droid.load_session");
  const sent = (id: string) => {
    const { method, params } = JSON.parse(call.respond!(response(id, { result: {} }))!);
    return [method, params];
  };
  assert.deepEqual(sent("1"), ["droid.get_context_stats", {}]);
  assert.deepEqual(sent("2"), ["droid.compact_session", { customInstructions: "keep the plan" }]);
  assert.deepEqual(sent("3"), ["droid.get_context_stats", {}]);
  assert.equal(call.respond!(response("4", { result: {} })), null);
  assert.equal(call.respond!(JSON.stringify({ type: "notification", method: "droid.session_notification" })), undefined);
  assert.equal(call.respond!(response("1", { error: { message: "no session" } })), null);
});

test("compact reads the sizes and the session's ID, or Droid's error", async () => {
  const { parse } = await compactCall();
  const until3 = [response("1", { result: {} }), response("2", { result: { used: 120_000, limit: 200_000 } }), response("3", { result: { newSessionId: "s2" } })];
  assert.equal(parse(until3.join("\n")), undefined);
  assert.deepEqual(parse([...until3, response("4", { result: { used: 9000, limit: 200_000 } })].join("\n")), {
    sessionId: "s2",
    stats: { contextUsed: 9000, contextWindow: 200_000 },
    compaction: { before: 120_000, after: 9000 },
  });
  assert.deepEqual(parse(response("1", { error: { message: "no session" } })), { sessionId: "s1", isError: true, result: "no session" });
});
