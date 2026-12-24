import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import type { ShellAccess, ShellRefusal, ShellRequest } from "@notation/factory";
import { OUTPOST_HEADERS, type OutpostShell } from "./outpost-api.ts";
import { listInstances, type OutpostAccess, openShell, releaseShell, remoteCommand, sshArgv, verifyOutpostRequest } from "./shell.ts";

const access: OutpostAccess = { accountId: "acct", worker: "hub-outpost-abc", url: "https://hub-outpost-abc.acme.workers.dev", rootKey: "root" };

const grant: Pick<ShellRequest, "runtimes" | "files" | "cloneToken" | "tokens" | "providerTokens"> = {
  runtimes: ["claude"],
  files: {},
  cloneToken: "clone",
  tokens: [{ policy: "code", repo: "acme/api", token: "push" }],
  providerTokens: [{ policy: "publish", token: "npm" }],
};

/** `openShell`'s answer, which these tests expect to connect. */
const opened = async (answer: Promise<ShellAccess | ShellRefusal | "lapsed">) => {
  const result = await answer;
  assert.ok(result !== "lapsed" && !("refused" in result));
  return result as ShellAccess;
};

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Has `fetch` answer as an outpost Worker would, once it checks the deployer's signature, and records each request. */
const fakeOutpost = (answer: (path: string, body: unknown) => Response) => {
  const requests: { path: string; body: unknown }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const headers = init.headers as Record<string, string>;
    const body = init.body as string;
    const ok = await verifyOutpostRequest("root", access.worker, path, headers[OUTPOST_HEADERS.timestamp]!, body, headers[OUTPOST_HEADERS.signature]!);
    if (!ok) return new Response("bad signature", { status: 401 });
    requests.push({ path, body: JSON.parse(body) });
    return answer(path, JSON.parse(body));
  }) as typeof fetch;
  return requests;
};

const attached = () => Response.json({ id: "0123abcd", answer: { script: "/data/shell/leases/l-1" } });

test("a request signed for one path of an outpost Worker doesn't verify for another", async () => {
  const requests = fakeOutpost(() => Response.json({ instances: [] }));
  await listInstances(access, "acme/api", "dev");
  assert.equal(requests.length, 1);
  assert.equal(await verifyOutpostRequest("root", access.worker, "/runs", "1", "{}", "x"), false);
});

test("instances come from the outpost Worker's record, and a Worker that is still building has none", async () => {
  fakeOutpost(() => Response.json({ instances: [{ name: "worktree:issue-1", running: true }] }));
  assert.deepEqual(await listInstances(access, "acme/api", "dev"), [
    { repo: "acme/api", container: "dev", name: "worktree:issue-1", running: true },
  ]);
  fakeOutpost(() => new Response("building", { status: 503 }));
  assert.deepEqual(await listInstances(access, "acme/api", "dev"), []);
});

test("a shell wakes the instance through its outpost Worker, and connects with ssh through wrangler to its Durable Object ID", async () => {
  const requests = fakeOutpost(() => attached());
  const shell = await opened(openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", ...grant }));
  const body = requests[0]!.body as OutpostShell;
  assert.equal(requests[0]!.path, "/shell");
  assert.deepEqual(body, {
    name: "worktree:issue-1",
    container: "dev",
    lease: shell.lease,
    runtimes: ["claude"],
    attach: { repo: "acme/api", files: {}, cloneToken: "clone", tokens: grant.tokens, providerTokens: grant.providerTokens },
  });
  assert.match(shell.argv[2] ?? "", /^ProxyCommand=sh -c '.*' %h$/);
  assert.deepEqual([...shell.argv.slice(0, 2), ...shell.argv.slice(3, -1)], [
    "ssh",
    "-o",
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "LogLevel=ERROR",
    "-t",
    "cloudchamber@0123abcd",
    "--",
  ]);
  assert.deepEqual(shell.env, { CLOUDFLARE_ACCOUNT_ID: "acct" });
  assert.equal(shell.leaseMs, 5 * 60 * 1000);

  const renewed = await opened(
    openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", command: ["ls"], lease: shell.lease, ...grant }),
  );
  assert.equal(renewed.lease, shell.lease);
  assert.equal((requests[1]!.body as OutpostShell).lease, shell.lease);
  assert.equal((requests[1]!.body as OutpostShell).renew, true);
  // A command runs without a terminal, so its output can be piped.
  assert.ok(!renewed.argv.includes("-t"));
});

test("a resume sends the session to the runner, runs the lease's script with a terminal, and its release reaches the runner", async () => {
  const requests = fakeOutpost((path) => (path === "/shell" ? attached() : Response.json({ ok: true })));
  const session = { conversation: "c1", agent: { id: "coder", runtime: "claude" }, runtimeSession: "s-1" };
  const shell = await opened(openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", session, ...grant }));
  assert.deepEqual((requests[0]!.body as OutpostShell).attach.session, session);
  assert.ok(shell.argv.includes("-t"));
  // The script runs the session's interface, so the remote command names the script only once.
  assert.equal(shell.argv.at(-1)!.split("'/data/shell/leases/l-1'").length, 2);

  await releaseShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", lease: shell.lease });
  assert.deepEqual(requests[1], { path: "/release", body: { name: "worktree:issue-1", lease: shell.lease } });
});

test("a shell fails with the outpost's message, such as when the container is at its maximum instances", async () => {
  fakeOutpost(() => Response.json({ error: "The container `dev` is already running its maximum of 5 instances." }, { status: 502 }));
  await assert.rejects(openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", ...grant }), /maximum of 5 instances/);
  fakeOutpost(() => new Response("building", { status: 503 }));
  await assert.rejects(openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", ...grant }), /first image build/);
});

test("a renewal of a lease that the runner no longer has resolves to lapsed", async () => {
  fakeOutpost(() => Response.json({ lapsed: true }));
  assert.equal(await openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", lease: "l1", ...grant }), "lapsed");
});

test("a runner's 409 or 422 resolves to a refusal with its status", async () => {
  fakeOutpost(() => Response.json({ refused: 409, error: "A run is in progress in this worktree." }));
  assert.deepEqual(await openShell(access, { repo: "acme/api", container: "dev", name: "worktree:issue-1", ...grant }), {
    refused: 409,
    error: "A run is in progress in this worktree.",
  });
});

/** A lease's script as the runner writes it, for a worktree `dir`, reading `dir/env`. */
const leaseScript = (dir: string, mode = 0o700) => {
  const script = join(dir, "script");
  const lines = [`set -a; . '${join(dir, "env")}'; set +a`, `cd '${dir}' || exit 1`, `exec "$@"`];
  writeFileSync(script, `${lines.join("\n")}\n`, { mode });
  return script;
};

test("the remote command exits with a message when it can't read the lease's script", { skip: process.getuid?.() === 0 }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-shell-")));
  writeFileSync(join(dir, "env"), "export SECRET=x\n");
  const result = spawnSync("sh", ["-c", remoteCommand({ script: leaseScript(dir, 0o000) }, ["echo", "ran"])], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /can't read the instance's credentials/);
});

test("the remote command runs the lease's script with the command, and keeps its exit code", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-shell-")));
  writeFileSync(join(dir, "env"), "export SECRET='it'\\''s here'\n");
  const answer = { script: leaseScript(dir) };
  const printed = spawnSync("sh", ["-c", remoteCommand(answer, ["sh", "-c", 'printf "%s|%s|%s" "$PWD" "$SECRET" "$1"', "x", "it's"])], {
    encoding: "utf8",
  });
  assert.equal(printed.stdout, `${dir}|it's here|it's`);
  assert.equal(spawnSync("sh", ["-c", remoteCommand(answer, ["sh", "-c", "exit 7"])]).status, 7);
});

test("an interactive remote command opens a new terminal as factory and sets TERM, and a command runs without one", () => {
  const answer = { script: "/data/shell/leases/l1" };
  const interactive = remoteCommand(answer, [], true);
  assert.match(interactive, /^export TERM="\$\{TERM:-xterm-256color\}"; /);
  assert.match(interactive, /w="setsid -w -c"/);
  assert.match(interactive, /exec \$w runuser --pty -u factory -- /);
  assert.match(interactive, /exec \$w su --pty factory /);
  const command = remoteCommand(answer, ["true"]);
  assert.doesNotMatch(command, /--pty|TERM=|setsid/);
});

test("the ProxyCommand runs cf containers ssh --stdio, or wrangler without cf, or says it needs one", () => {
  const proxy = (sshArgv("0123abcd", "true", false)[2] ?? "").replace(/^ProxyCommand=/, "").replaceAll("%h", "0123abcd");
  const bin = (tools: string[]) => {
    const dir = mkdtempSync(join(tmpdir(), "factory-proxy-"));
    for (const tool of tools) writeFileSync(join(dir, tool), `#!/bin/sh\necho ${tool} "$@"\n`, { mode: 0o755 });
    return dir;
  };
  const run = (tools: string[]) => spawnSync("/bin/sh", ["-c", proxy], { encoding: "utf8", env: { PATH: `${bin(tools)}:/usr/bin:/bin` } });
  assert.equal(run(["cf", "wrangler"]).stdout, "cf containers ssh 0123abcd --stdio\n");
  assert.equal(run(["wrangler"]).stdout, "wrangler containers ssh 0123abcd\n");
  const neither = run([]);
  assert.equal(neither.status, 1);
  assert.match(neither.stderr, /needs the cf CLI or wrangler/);
});

test("the ssh command takes the remote command as one argument", () => {
  assert.deepEqual(sshArgv("id1", "echo hi", false).slice(-3), ["cloudchamber@id1", "--", "echo hi"]);
});
