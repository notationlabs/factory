import assert from "node:assert/strict";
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
