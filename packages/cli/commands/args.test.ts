import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFlags, wantsHelp } from "./args.ts";

const bin = fileURLToPath(new URL("../bin/factory.ts", import.meta.url));

/** What the fake `notation plan --json` prints. */
const PLAN = [
  { event: "plan.resource", id: "router-worker", type: "cloudflare/workers/WorkerScript", decision: "noop" },
  { event: "plan.finished" },
].map((event) => JSON.stringify(event)).join("\n");

/**
 * Runs the CLI in an empty hub, or with `signedIn`, in a directory with no
 * hub, with a cached session for the hub at that URL. The only
 * `notation` is a fake in the hub's `node_modules/.bin` that records its
 * arguments, so no command can reach a real hub.
 */
const factory = async (t: TestContext, args: string[], signedIn?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "calls");
  if (signedIn) {
    const config = join(dir, ".config", "notation-factory");
    mkdirSync(config, { recursive: true });
    const session = { session: "s", operator: "alice", expires: Date.now() + 60 * 60 * 1000 };
    writeFileSync(join(config, "sessions.json"), JSON.stringify({ [signedIn]: session }));
  } else writeFileSync(join(dir, "factory.infra.ts"), "");
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "notation"), `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1 $2" != "plan --json" ] || echo '${PLAN}'\n`, { mode: 0o755 });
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
  "repo uninstall",
  "repo status",
  "container ssh",
  "container resume",
  "jobs pause",
  "jobs resume",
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
  const results = await factoryEach(t, ["infra up", "infra up --dry-run --credential a.b@1=A --credential c.d@2=C", "infra down --yes"]);
  assert.deepEqual(
    results.map((r) => r.calls),
    [
      "deploy",
      "plan --credential a.b@1=A --credential c.d@2=C",
      "destroy --yes",
    ],
  );
});

test("infra down destroys the hub only after a yes, and --dry-run only shows what would go", async (t) => {
  const [asked, dryRun] = await factoryEach(t, ["infra down", "infra down --dry-run"]);
  assert.equal(asked!.status, 1);
  assert.match(asked!.stderr, /Pass --yes/);
  assert.equal(asked!.calls, "");
  assert.equal(dryRun!.status, 0, dryRun!.stderr);
  assert.match(dryRun!.stdout, /router-worker/);
  assert.equal(dryRun!.calls, "plan --json");
});

test("infra status and replay call the hub that you're signed in to, from any directory", async (t) => {
  const asked: string[] = [];
  const hub = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ repos: [], failed: [], replayed: [], skipped: [] }));
  });
  await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  for (const command of ["status", "replay"]) {
    const { status, stderr } = await factory(t, ["infra", command], url);
    assert.equal(status, 0, stderr);
  }
  assert.deepEqual(asked, ["GET /admin/repos Bearer s", "GET /admin/deliveries Bearer s", "POST /admin/replay Bearer s"]);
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

test("jobs resume asks a named hub directly, since a hub that lost the repo's outpost no longer says that it serves it", async (t) => {
  const asked: string[] = [];
  const hub = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    asked.push(`${req.method} ${req.url} ${body}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url!.startsWith("/admin/serves") ? { serves: false, containers: [] } : { jobs: [] }));
  });
  await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
  t.after(() => hub.close());
  const url = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  const named = await factory(t, ["jobs", "resume", "--repo", "acme/api", "--issue", "7", "--hub", url], url);
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /Resumed the jobs of acme\/api#7/);
  assert.deepEqual(asked, ['POST /admin/jobs/resume {"repo":"acme/api","issue":7}']);
  assert.match((await factory(t, ["jobs", "pause", "--repo", "acme/api"], url)).stderr, /No hub that you're signed in to serves acme\/api/);
});
