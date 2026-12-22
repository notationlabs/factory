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
