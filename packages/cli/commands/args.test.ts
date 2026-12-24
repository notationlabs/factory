import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFlags, wantsHelp } from "./args.ts";

const bin = fileURLToPath(new URL("../bin/factory.ts", import.meta.url));

/**
 * Runs the CLI in an empty hub. PATH has only a fake `bun` that records its
 * arguments, so no command can reach Notation or a real hub.
 */
const factory = async (t: TestContext, args: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  writeFileSync(join(dir, "factory.infra.ts"), "");
  writeFileSync(join(dir, "bun"), `#!/bin/sh\necho "$@" >> '${log}'\n`);
  chmodSync(join(dir, "bun"), 0o755);
  const child = spawn(process.execPath, [bin, ...args], {
    cwd: dir,
    env: { PATH: dir, HOME: dir },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => (stdout += data));
  child.stderr.on("data", (data) => (stderr += data));
  const [status] = await once(child, "close");
  return { name: args.join(" "), status, stdout, stderr, calls: existsSync(log) ? readFileSync(log, "utf8").trim() : "" };
};

/** Runs the CLI with each of `runs`, a few at a time, because each run takes about a second to start. */
const factoryEach = async (t: TestContext, runs: string[]) => {
  const results: Awaited<ReturnType<typeof factory>>[] = [];
  for (let i = 0; i < runs.length; i += 4) {
    results.push(...(await Promise.all(runs.slice(i, i + 4).map((run) => factory(t, run.split(" "))))));
  }
  return results;
};

const commands = [
  "infra up",
  "infra status",
  "infra replay",
  "infra down",
  "infra sign-in",
  "repo install",
  "repo status",
  "container ssh",
  "container resume",
];

test("--help and -h print the usage and run no command", async (t) => {
  const runs = [...commands.map((c) => `${c} --help`), "--help", "infra down -h", "infra up --credential --help"];
  for (const { name, status, stdout, calls } of await factoryEach(t, runs)) {
    assert.equal(calls, "", name);
    assert.match(stdout, /^Usage:/, name);
    assert.equal(status, 0, name);
  }
});

test("a command fails without running when it's given an argument that it doesn't take", async (t) => {
  // container.test.ts covers the container commands' arguments.
  const runs = commands.filter((c) => !c.startsWith("container")).map((c) => `${c} --nope`);
  for (const { name, status, stderr, calls } of await factoryEach(t, [...runs, "infra down help"])) {
    assert.equal(calls, "", name);
    assert.match(stderr, /--nope isn't a flag|doesn't take help/, name);
    assert.equal(status, 1, name);
  }
});

test("infra up and down run Notation with their flags", async (t) => {
  const results = await factoryEach(t, ["infra up", "infra up --dry-run --credential a.b@1=A --credential c.d@2=C", "infra down"]);
  assert.deepEqual(
    results.map((r) => r.calls),
    [
      "x --bun notation deploy --pretty",
      "x --bun notation plan --credential a.b@1=A --credential c.d@2=C --pretty",
      "x --bun notation destroy --pretty",
    ],
  );
});

test("--help after -- belongs to the remote command", () => {
  assert.equal(wantsHelp(["container", "ssh", "--", "ls", "--help"]), false);
  assert.equal(wantsHelp(["container", "ssh", "--help", "--", "ls"]), true);
});

test("flags are values, lists or switches", () => {
  const { values, lists, switches, rest } = parseFlags(["--repo", "a/b", "x", "--credential", "1", "--dry-run", "--credential", "2"], {
    values: ["repo"],
    lists: ["credential"],
    switches: ["dry-run"],
    positionals: 1,
  });
  assert.deepEqual(values, { repo: "a/b" });
  assert.deepEqual(lists, { credential: ["1", "2"] });
  assert.deepEqual([...switches], ["dry-run"]);
  assert.deepEqual(rest, ["x"]);
  assert.throws(() => parseFlags(["--credential"], { lists: ["credential"] }), /--credential needs a value/);
});
