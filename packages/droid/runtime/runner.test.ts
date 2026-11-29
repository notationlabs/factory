import assert from "node:assert/strict";
import { test } from "node:test";
import droid from "./runner.ts";

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("parse reads the run's turns from the completion event", () => {
  const output = droid.parse(lines({ type: "system", subtype: "init", model: "m" }, { type: "completion", finalText: "done", numTurns: 4, session_id: "s1" }));
  assert.deepEqual(output, { result: "done", sessionId: "s1", stats: { turns: 4 } });
  assert.deepEqual(droid.parse(lines({ type: "completion", finalText: "done" }))?.stats, {});
});

test("interactive opens the CLI's interface on the session", () => {
  assert.deepEqual(droid.interactive?.("s1"), { argv: ["droid", "--resume", "s1"] });
});
