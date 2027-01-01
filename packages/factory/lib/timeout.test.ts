import assert from "node:assert/strict";
import test from "node:test";
import { parseTimeout } from "./timeout.ts";

test("a timeout is a number of seconds, minutes or hours, of at least a minute and without a maximum", () => {
  assert.equal(parseTimeout("60s"), 60_000);
  assert.equal(parseTimeout("45m"), 45 * 60_000);
  assert.equal(parseTimeout("100h"), 100 * 3_600_000);
  for (const value of ["59s", "0h", "4", "1.5h", "4 h", "", "9".repeat(400) + "h"]) assert.equal(parseTimeout(value), undefined, value);
});
