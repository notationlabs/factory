import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("the installer keeps the CLI with its helpers and fails if the code mode host is missing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "factory-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  const pkg = join(root, "package");
  mkdirSync(bin);
  mkdirSync(join(pkg, "bin"), { recursive: true });
  const executable = (path: string, body: string) => writeFileSync(path, "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  executable(join(bin, "curl"), `
    test "$2" = "https://github.com/openai/codex/releases/latest/download/codex-package-$(uname -m)-unknown-linux-musl.tar.gz" || exit 1
    tar -czf "$4" -C "$PACKAGE" bin
  `);
  executable(join(pkg, "bin/codex"), 'test "$1" = --version');
  executable(join(pkg, "bin/codex-exec-server"), 'test "$1" = --help');
  const setup = readFileSync(new URL("setup.sh", import.meta.url), "utf8")
    .replaceAll("/opt/codex", join(root, "installed"))
    .replaceAll("/usr/local/bin", bin);
  const install = () => spawnSync("sh", ["-c", setup], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, PACKAGE: pkg },
    encoding: "utf8",
  });
  const incomplete = install();
  assert.notEqual(incomplete.status, 0);
  assert.match(incomplete.stderr, /codex-code-mode-host/);
  executable(join(pkg, "bin/codex-code-mode-host"), 'test "$1" = --help');
  const complete = install();
  assert.equal(complete.status, 0, complete.stderr);
  assert.equal(realpathSync(join(bin, "codex")), realpathSync(join(root, "installed/bin/codex")));
});
