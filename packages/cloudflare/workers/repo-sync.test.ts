import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Node has no `cloudflare:workers`, and the queue needs only its base class.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "cloudflare:workers"
      ? { shortCircuit: true, url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }" }
      : next(specifier, context),
});
const { RepoSync } = await import("./repo-sync.ts");

const start = (deploy: (repo: string, ref?: string) => Promise<void>) => {
  const values = new Map<string, unknown>();
  let alarm = 0;
  const storage = {
    get: async (key: string) => values.get(key),
    put: async (key: string, value: unknown) => void values.set(key, value),
    delete: async (key: string) => values.delete(key),
    setAlarm: async (time: number) => void (alarm = time),
  };
  const channel = {
    read: async (_repo: string, _dir: string, ref?: string) => ({ ref, files: {} }),
    writeStatus: async () => {},
  };
  const env = {
    CHANNEL: channel,
    FACTORY_KV: {
      get: async (key: string) =>
        key === "config"
          ? { connections: { "fake/main": { provider: "fake", channel: "CHANNEL" } }, codeHost: { provider: "fake", connection: "main", allow: [{ owner: "acme" }] } }
          : null,
      put: async () => {},
      list: async () => ({ keys: [], list_complete: true }),
    },
    FACTORY_DEPLOYER: {
      deploy: async (repo: string, { ref }: { ref?: string }) => {
        await deploy(repo, ref);
        return { state: "deployed", ref, at: "now" };
      },
    },
  };
  const sync = new RepoSync({ storage } as never, env as never);
  return { sync, size: () => values.size, delay: () => alarm - Date.now() };
};

test("only a repo's latest change is deployed", async () => {
  const deployed: string[] = [];
  const { sync, size } = start(async (repo, ref) => void deployed.push(`${repo} ${ref}`));
  await sync.start({ repo: "acme/api", ref: "old" });
  await sync.start({ repo: "acme/api", ref: "new" });
  await sync.alarm();
  await sync.alarm();
  assert.deepEqual(deployed, ["acme/api new"]);
  assert.equal(size(), 0);
});

test("a failed deploy is retried after a growing delay, and dropped after 8 tries", async () => {
  let tries = 0;
  const { sync, size, delay } = start(async () => {
    tries++;
    throw new Error("timeout");
  });
  await sync.start({ repo: "acme/api" });
  await sync.alarm();
  assert.ok(delay() > 25_000 && delay() <= 45_000);
  await sync.alarm();
  assert.ok(delay() > 55_000 && delay() <= 90_000);
  for (let i = 0; i < 10; i++) await sync.alarm();
  assert.equal(tries, 8);
  assert.equal(size(), 0);
});

test("a change that arrives during a deploy is deployed next", async () => {
  const deployed: string[] = [];
  const { sync } = start(async (repo, ref) => {
    deployed.push(ref!);
    if (ref === "old") await sync.start({ repo, ref: "new" });
  });
  await sync.start({ repo: "acme/api", ref: "old" });
  await sync.alarm();
  await sync.alarm();
  assert.deepEqual(deployed, ["old", "new"]);
});
