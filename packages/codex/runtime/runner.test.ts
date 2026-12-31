import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import codex from "./runner.ts";

test("only commentary goes to the progress comment, and only a completed turn has a final answer", () => {
  const thread = '{"type":"thread.started","thread_id":"abc"}';
  const progress = '{"type":"item.completed","item":{"type":"agent_message","phase":"commentary","text":"Checking"}}';
  const answer = '{"type":"item.completed","item":{"type":"agent_message","phase":"final_answer","text":"Done"}}';
  const output = [thread, progress, answer].join("\n");
  assert.equal(codex.session?.(thread), "abc");
  assert.equal(codex.message?.(progress), "Checking");
  assert.equal(codex.message?.(answer), undefined);
  assert.equal(codex.parse(output), undefined);
  assert.deepEqual(codex.parse(output + '\n{"type":"turn.completed"}'), { sessionId: "abc", result: "Done" });
  assert.deepEqual(codex.parse(output + '\n{"type":"turn.failed","error":{"message":"failed"}}'), {
    sessionId: "abc", isError: true, result: "failed",
  });
});

test("only a refreshable ChatGPT login can seed or replace the stored credentials", () => {
  const credential = codex.credential!;
  assert.equal(credential.env, "CODEX_AUTH_JSON");
  assert.equal(credential.file, "auth.json");
  for (const value of ["secret", '{"auth_mode":"apikey"}', '{"auth_mode":"chatgpt","tokens":{"access_token":"x"}}']) {
    assert.equal(credential.valid(value), false);
  }
  assert.ok(credential.valid('{"auth_mode":"chatgpt","tokens":{"access_token":"x","refresh_token":"y"}}'));
});

test("the footer uses the latest turn settings from this run of the thread", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "rollout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const day = join(dir, "2026/12/22");
  await mkdir(day, { recursive: true });
  const turn = (time: number, model: string, effort?: string) =>
    JSON.stringify({ timestamp: new Date(time).toISOString(), type: "turn_context", payload: { model, effort } });
  const start = Date.parse("2026-12-22T12:00:00Z");
  await writeFile(join(day, "rollout-1-abc.jsonl"), [
    turn(start - 1, "old", "low"),
    turn(start, "initial"),
    turn(start + 1, "selected", "high"),
    '{"type":"turn_context"',
  ].join("\n"));
  await writeFile(join(day, "rollout-2-def.jsonl"), turn(start + 2, "other"));
  assert.deepEqual(await codex.transcriptSettings!(dir, "abc", start), { model: "selected", effort: "high" });
  assert.equal(await codex.transcriptSettings!(dir, "abc", start + 2), undefined);
  assert.deepEqual(await codex.transcriptSettings!(dir, "def", start), { model: "other" });
  assert.equal(await codex.transcriptSettings!(dir, "missing", start), undefined);
});

const compactCall = (focus?: string) =>
  codex.compact!(
    { agent: { id: "assistant", runtime: "codex" } } as Parameters<NonNullable<typeof codex.compact>>[0],
    { cwd: "/w", prompt: "", systemPrompt: "", dataDir: "/data", configDir: "/c" },
    "t1",
    focus,
  );
const serverLines = (...messages: object[]) => messages.map((m) => JSON.stringify(m)).join("\n");
const usage = (totalTokens: number) => ({ method: "thread/tokenUsage/updated", params: { tokenUsage: { total: { totalTokens: 99_999 }, last: { totalTokens }, modelContextWindow: 258_400 } } });
const compactionItem = (method: string) => ({ method, params: { item: { type: "contextCompaction", id: "i1" } } });
const turnCompleted = (status: string, error: object | null = null) => ({ method: "turn/completed", params: { turn: { status, error } } });

test("compact resumes the thread on the app-server, compacts it, and closes the server once the turn completes", async () => {
  const call = await compactCall();
  assert.equal(call.args[0], "app-server");
  assert.equal(JSON.parse(call.input).method, "initialize");
  const sent = (message: object) => call.respond!(JSON.stringify(message))?.trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(sent({ id: 1, result: {} }), [{ method: "initialized" }, { id: 2, method: "thread/resume", params: { threadId: "t1" } }]);
  assert.deepEqual(sent({ id: 2, result: {} }), [{ id: 3, method: "thread/compact/start", params: { threadId: "t1" } }]);
  assert.equal(call.respond!(JSON.stringify({ id: 3, result: {} })), undefined);
  assert.equal(call.respond!(JSON.stringify(turnCompleted("completed"))), null);
  assert.equal(call.respond!(JSON.stringify({ id: 2, error: { message: "no thread" } })), null);
});

test("compact reads the thread's size before and after, and says that Codex ignored the focus", async () => {
  const stdout = serverLines({ id: 2, result: {} }, usage(120_000), compactionItem("item/started"), usage(9000), compactionItem("item/completed"), turnCompleted("completed"));
  const output = (await compactCall()).parse(stdout);
  assert.deepEqual(output, { sessionId: "t1", stats: { contextUsed: 9000, contextWindow: 258_400 }, compaction: { before: 120_000, after: 9000 } });
  assert.match((await compactCall("the plan")).parse(stdout)!.compaction!.note!, /ignored yours/);
  assert.equal((await compactCall()).parse(serverLines({ id: 2, result: {} }, usage(1))), undefined);
});

test("compact fails with the server's reason", async () => {
  const { parse } = await compactCall();
  assert.deepEqual(parse(serverLines({ id: 2, error: { message: "no thread" } })), { sessionId: "t1", isError: true, result: "no thread" });
  const failed = parse(serverLines(compactionItem("item/started"), turnCompleted("failed", { message: "it broke" })));
  assert.equal(failed!.result, "it broke");
  // Codex can report a failure as an event, and still complete the turn.
  const quiet = parse(serverLines({ method: "error", params: { error: { message: "stream lost" } } }, turnCompleted("completed")));
  assert.equal(quiet!.isError, true);
  assert.equal(quiet!.result, "stream lost");
});

test("exec reports the usage reset in local time on the failed turn", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 11, 31, 2).getTime() });
  const failed = (message: string) => codex.parse(JSON.stringify({ type: "turn.failed", error: { message } }))?.usageLimit;
  const prefix = "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits";
  assert.deepEqual(failed(prefix + " or try again at 4:50 AM."), { resetsAt: new Date(2026, 11, 31, 4, 50).getTime() });
  assert.deepEqual(failed(prefix + " or try again at Jan 2nd, 2027 9:50 PM."), { resetsAt: new Date(2027, 0, 2, 21, 50).getTime() });
  assert.deepEqual(failed("You’ve hit your usage limit."), {});
  assert.equal(failed("exceeded retry limit, last status: 429 Too Many Requests. Try again later."), undefined);
  assert.equal(failed("401 Unauthorized"), undefined);
  assert.equal(codex.parse(JSON.stringify({ type: "error", message: prefix })), undefined);
});
