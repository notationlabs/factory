import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const cli = join(import.meta.dirname, "../bin/factory.ts");
const factory = (cwd: string, ...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], { cwd });

test("infra upgrade-state runs `notation state deploy` in the hub, with loadEnv", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "factory-hub-"));
  t.after(() => rm(dir, { recursive: true }));
  await assert.rejects(factory(dir, "infra", "upgrade-state"), /There's no factory\.infra\.ts/);

  const bin = join(dir, "node_modules", ".bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "notation"), '#!/bin/sh\necho "$STATE_TOKEN: $*"\n', { mode: 0o755 });
  await writeFile(join(dir, "factory.infra.ts"), "");
  await writeFile(join(dir, "factory.config.ts"), 'export default { loadEnv: "env STATE_TOKEN=secret" };\n');
  assert.equal((await factory(dir, "infra", "upgrade-state")).stdout, "secret: state deploy\n");
  await assert.rejects(factory(dir, "infra", "upgrade-state", "--dry-run"), /--dry-run/);
});
