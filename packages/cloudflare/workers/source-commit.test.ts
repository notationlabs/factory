import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import git from "isomorphic-git";
import { commitSource, gitRemote } from "../lib/deployment/source-commit.ts";

test("outpost files cannot replace generated files by traversal or modify Git metadata", async () => {
  for (const path of [".factory/../outpost.js", ".factory/.git/config", ".factory/.GIT/HEAD", "/absolute", "nested\\file", "nul\0byte"]) {
    await assert.rejects(commitSource({ [path]: "invalid" }, [], "test"), /Invalid path/);
  }
});

test("the same recorded intent produces the same root commit across process restarts", async () => {
  const files = { ".factory/infra.ts": "throw new Error('must stay inert')", "wrangler.json": "{}" };
  const first = await commitSource(files, [], "attempt 1", 1_800_000_000);
  const replay = await commitSource(files, [], "attempt 1", 1_800_000_000);
  const retry = await commitSource(files, [], "attempt 2", 1_800_000_000);
  assert.equal(first.commit, replay.commit);
  assert.notEqual(first.commit, retry.commit);
});

test("an empty Git remote accepts the first root commit and a replacement from a fresh client", { timeout: 20_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
  const command = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  command("init", "--bare", "--initial-branch=main", "outpost.git");
  command("-C", "outpost.git", "config", "http.receivepack", "true");
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== "Bearer local-test") return response.writeHead(401).end();
    const { pathname, search } = new URL(request.url!, "http://localhost");
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const input = Buffer.concat(chunks);
    const result = execFileSync("git", ["http-backend"], {
      input, cwd: root, stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathname, QUERY_STRING: search.slice(1), REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"], CONTENT_LENGTH: String(input.length),
        HTTP_GIT_PROTOCOL: request.headers["git-protocol"]?.toString(),
      },
    });
    const boundary = result.indexOf("\r\n\r\n");
    for (const line of result.subarray(0, boundary).toString().split("\r\n")) {
      const [name, value] = line.split(": ", 2);
      if (name === "Status") response.statusCode = parseInt(value!, 10);
      else response.setHeader(name!, value!);
    }
    response.end(result.subarray(boundary + 4));
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const remote = () => gitRemote(`http://127.0.0.1:${address.port}/outpost.git`, "local-test");
  assert.equal(await remote().head(), null);
  for (const attempt of ["first", "next"]) {
    const source = {
      worker: "outpost", container: "dev", hash: attempt,
      files: { Dockerfile: attempt, "bin/run": "#!/bin/sh\n" }, executables: ["bin/run"],
    };
    const prepared = await remote().prepare(source, attempt, 1_800_000_000);
    await prepared.push();
    assert.equal(await remote().head(), prepared.commit);
    assert.equal(command("-C", "outpost.git", "show", "main:Dockerfile"), attempt);
    assert.equal(command("-C", "outpost.git", "rev-list", "--count", "main"), "1");
    assert.match(command("-C", "outpost.git", "ls-tree", "main", "bin/run"), /^100755 /);
  }
});

test("the commit keeps the files at executables executable, and the rest not", async () => {
  const files = { "Dockerfile": "FROM scratch\n", ".factory/bin/start": "#!/bin/sh\n", ".factory/infra.ts": "export {}\n" };
  const { fs, dir, commit } = await commitSource(files, [".factory/bin/start"], "test");
  const modes: Record<string, string> = {};
  await git.walk({
    fs,
    dir,
    trees: [git.TREE({ ref: commit })],
    map: async (path, [entry]) => {
      if ((await entry!.type()) === "blob") modes[path] = (await entry!.mode()).toString(8);
    },
  });
  assert.deepEqual(modes, { Dockerfile: "100644", ".factory/bin/start": "100755", ".factory/infra.ts": "100644" });
});
