import assert from "node:assert/strict";
import { test } from "node:test";
import * as v from "valibot";
import { commitTrailerSchema } from "./commit-trailer.ts";

test("a commit trailer is one line, with a key and a value", () => {
  for (const value of ["Co-authored-by: Acme Bot <bot@acme.com>", "Agent: codex"]) assert.ok(v.is(commitTrailerSchema, value), value);
  for (const value of ["", "Agent", "Agent:", "Agent:codex", "Written by: codex", "Agent: codex\nRefs: 1"]) {
    assert.ok(!v.is(commitTrailerSchema, value), value);
  }
});
