import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters, styleText } from "node:util";
import { downPreview } from "./down.ts";
import { describeJobs } from "./jobs.ts";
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
