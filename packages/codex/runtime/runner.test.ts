import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

test("interactive resume requires a ChatGPT login and keeps credentials out of arguments and errors", async (t) => {
  const configDir = await mkdtemp(join(tmpdir(), "factory-login-"));
  t.after(() => rm(configDir, { recursive: true }));
  const resume = async () => codex.interactive!("abc", { id: "coder", runtime: "codex" }, { cwd: "/w", dataDir: "/data", configDir });
  for (const auth of ['{"auth_mode":"apikey"}', 'secret']) {
    await writeFile(join(configDir, "auth.json"), auth);
    await assert.rejects(resume, /codex login --device-auth/);
  }
  await writeFile(join(configDir, "auth.json"), '{"auth_mode":"chatgpt","tokens":{"access_token":"secret"}}');
  assert.deepEqual(await resume(), { argv: ["codex", "resume", "abc", "-c", 'forced_login_method="chatgpt"'] });
});
