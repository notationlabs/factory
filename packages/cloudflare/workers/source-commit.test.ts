import assert from "node:assert/strict";
import { test } from "node:test";
import git from "isomorphic-git";
import { commitSource } from "../lib/deployment/source-commit.ts";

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
