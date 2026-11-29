import assert from "node:assert/strict";
import { test } from "node:test";
import cursor from "./runner.ts";

const lines = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n");

test("parse reads the model's name from the init event", () => {
  const output = cursor.parse(
    lines({ type: "system", subtype: "init", model: "Composer 2.5", session_id: "s1" }, { type: "result", result: "done", session_id: "s1" }),
  );
  assert.deepEqual(output, { result: "done", isError: undefined, sessionId: "s1", stats: { modelName: "Composer 2.5" } });
  assert.deepEqual(cursor.parse(lines({ type: "result", result: "done" }))?.stats, {});
});

test("interactive opens the CLI's interface on the session", () => {
  assert.deepEqual(cursor.interactive?.("s1"), { argv: ["agent", "--resume", "s1"] });
});
