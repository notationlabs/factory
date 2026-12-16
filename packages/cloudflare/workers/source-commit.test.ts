import assert from "node:assert/strict";
import { test } from "node:test";
import git from "isomorphic-git";
import { commitSource, gitRemote } from "../lib/deployment/source-commit.ts";
import { gitServer } from "./test/git.ts";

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
  const { url, command } = await gitServer(t);
  const remote = () => gitRemote(url, "local-test");
  assert.equal(await remote().head(), null);
  for (const attempt of ["first", "next"]) {
    const source = {
      worker: "outpost", container: "dev", hash: attempt,
      files: { Dockerfile: attempt, "bin/run": "#!/bin/sh\n" }, executables: ["bin/run"],
    };
    const prepared = await remote().prepare(source, attempt, 1_800_000_000);
    await prepared.push(await remote().head());
    assert.equal(await remote().head(), prepared.commit);
    assert.equal(command("-C", "outpost.git", "show", "main:Dockerfile"), attempt);
    assert.equal(command("-C", "outpost.git", "rev-list", "--count", "main"), "1");
    assert.match(command("-C", "outpost.git", "ls-tree", "main", "bin/run"), /^100755 /);
  }
});

test("a stale push cannot overwrite a newer head even if both clients observed an empty repo", async (t) => {
  const { url, pushes } = await gitServer(t);
  const remote = gitRemote(url, "local-test");
  const source = { worker: "outpost", files: { Dockerfile: "FROM scratch" }, executables: [] };
  const first = await remote.prepare(source, "first", 1_800_000_000);
  const stale = await remote.prepare(source, "second", 1_800_000_000);

  await first.push(null);
  await assert.rejects(stale.push(null));

  assert.equal(await remote.head(), first.commit);
  assert.equal(pushes(), 1);
});

test("a retry pushes the previous tree under a fresh commit without checking out any files", async (t) => {
  const { url, command } = await gitServer(t);
  const remote = gitRemote(url, "local-test");
  const source = { worker: "outpost", files: { "bin/setup": "exit 1" }, executables: ["bin/setup"] };
  const first = await remote.prepare(source, "initial", 1_800_000_000);
  await first.push(null);

  const retry = await remote.prepare({ worker: source.worker, commit: first.commit }, "retry", 1_800_000_001);
  await retry.push(first.commit);

  assert.notEqual(retry.commit, first.commit);
  assert.equal(await remote.head(), retry.commit);
  assert.equal(command("-C", "outpost.git", "rev-parse", "main^"), first.commit);
  assert.equal(command("-C", "outpost.git", "diff", "main^", "main"), "");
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
