import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRunTimeout } from "./run-timeout.ts";

test("a run timeout is a number of seconds, minutes or hours, from 1 minute to 12 hours", () => {
  assert.equal(parseRunTimeout("60s"), 60_000);
  assert.equal(parseRunTimeout("45m"), 45 * 60_000);
  assert.equal(parseRunTimeout("12h"), 12 * 3_600_000);
  for (const value of ["59s", "13h", "721m", "0h", "4", "1.5h", "4 h", ""]) assert.equal(parseRunTimeout(value), undefined, value);
});
