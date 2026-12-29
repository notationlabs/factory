import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters, styleText } from "node:util";
import { downPreview } from "./down.ts";
import { describeJobs } from "./jobs.ts";
import { colourEnv } from "./shell.ts";
import { commands, mark, plain, type Style } from "./style.ts";

const coloured: Style = (format, text) => styleText(format, text, { validateStream: false });

test("plain text has no symbols or colour codes", () => {
  assert.equal(mark(plain, "done"), "");
  assert.equal(commands(plain, "Run `factory repo status`."), "Run `factory repo status`.");
});

test("a terminal gets symbols, and commands in colour", () => {
  assert.equal(mark(coloured, "failed"), "\x1b[31m✗\x1b[39m ");
  assert.equal(commands(coloured, "Run `a b`."), "Run \x1b[36m`a b`\x1b[39m.");
});

test("colour doesn't change the words of the output", () => {
  const nodes = [{ id: "router-worker", type: "cloudflare/workers/WorkerScript", decision: "noop" }];
  const preview = downPreview(nodes, ["acme/api"], coloured)!;
  assert.notEqual(preview, stripVTControlCharacters(preview));
  assert.match(stripVTControlCharacters(preview), /- cloudflare\/workers\/WorkerScript  router-worker/);
  const jobs = [{ issue: 7, name: "change", paused: true, running: [], locks: [] }];
  assert.equal(stripVTControlCharacters(describeJobs("pause", "acme/api", 7, jobs, coloured)[1]!), "  #7 change");
});

test("a command that Factory runs is told to use colour only when Factory does", (t) => {
  const before = process.env.FORCE_COLOR;
  t.after(() => {
    if (before === undefined) delete process.env.FORCE_COLOR;
    else process.env.FORCE_COLOR = before;
  });
  delete process.env.FORCE_COLOR;
  assert.deepEqual(colourEnv(coloured), { FORCE_COLOR: "1" });
  assert.deepEqual(colourEnv(plain), {});
  // A value that the person set stays as it is.
  process.env.FORCE_COLOR = "0";
  assert.deepEqual(colourEnv(coloured), {});
});
