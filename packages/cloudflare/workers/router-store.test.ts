import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { type RouterEnv, routerStore } from "./router-store.ts";
import type { KVNamespace } from "./types.ts";

const memoryKv = (): KVNamespace & { keys(): string[]; ttls: Map<string, number | undefined> } => {
  const values = new Map<string, string>();
  const ttls = new Map<string, number | undefined>();
  return {
    ttls,
    keys: () => [...values.keys()].sort(),
    get: (async (key: string, type?: "json") => {
      const value = values.get(key);
      if (value === undefined) return null;
      return type === "json" ? JSON.parse(value) : value;
    }) as KVNamespace["get"],
    put: async (key, value, options) => {
      values.set(key, value);
      ttls.set(key, options?.expirationTtl);
    },
    delete: async (key) => void values.delete(key),
    list: async ({ prefix }) => ({ keys: [...values.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true }),
  };
};

const deploys = async (kv: KVNamespace) => (await routerStore({ FACTORY_KV: kv } as unknown as RouterEnv)).deploys!;

const syncObject = async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier !== "cloudflare:workers") return next(specifier, context);
      const stub = "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env } }";
      return { shortCircuit: true, url: `data:text/javascript,${stub}` };
    },
  });
  const { RepoSync } = await import("./repo-sync.ts").finally(() => hooks.deregister());
  const kv = memoryKv();
  await kv.put("config", JSON.stringify({
    connections: { "fake/main": { channel: "CHANNEL" } },
    codeHost: { provider: "fake", connection: "main", allow: [{ owner: "acme" }] },
  }));
  const saved = new Map<string, unknown>();
  let alarm: number | undefined;
  const storage = {
    get: async (key: string) => structuredClone(saved.get(key)),
    put: async (key: string, value: unknown) => saved.set(key, structuredClone(value)),
    setAlarm: async (at: number) => { alarm = at; },
  };
  const env = { FACTORY_KV: kv } as unknown as RouterEnv;
  const object = () => new RepoSync({ storage }, env);
  const sync = object();
  const fire = async () => {
    assert.ok(alarm !== undefined);
    alarm = undefined;
    await sync.alarm();
  };
  return { sync, object, env, kv, fire, alarm: () => alarm };
};

test("a blocked removal retries after other work and rechecks repo access", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, env, kv, fire, alarm } = await syncObject();
  const removed: string[] = [];
  const accessible: string[] = [];
  env.CHANNEL = { repos: async () => accessible };
  env.FACTORY_DEPLOYER = { remove: async (repo: string) => {
    removed.push(repo);
    if (removed.length === 1) {
      await sync.start([{ repo: "acme/web", removed: true }]);
      throw new Error("active build");
    }
    if (repo === "acme/restored") throw new Error("active build");
  } } as RouterEnv["FACTORY_DEPLOYER"];
  await sync.start([{ repo: "acme/api", removed: true }]);
  await fire();
  assert.match((await (await deploys(kv)).list())[0]!.status.error!, /active build/);
  await fire();
  assert.ok(alarm()! > Date.now());
  t.mock.timers.tick(alarm()! - Date.now());
  await fire();
  assert.deepEqual(removed, ["acme/api", "acme/web", "acme/api"]);
  assert.deepEqual(await (await deploys(kv)).list(), []);
  await sync.start([{ repo: "acme/restored", removed: true }]);
  await fire();
  accessible.push("Acme/Restored");
  t.mock.timers.tick(alarm()! - Date.now());
  await fire();
  assert.equal(removed.length, 4);
  assert.equal(alarm(), undefined);
});

test("a persistent removal conflict stops retrying and remains in the operator log", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, env, kv, fire, alarm } = await syncObject();
  env.CHANNEL = { repos: async () => [] };
  env.FACTORY_DEPLOYER = { remove: async () => { throw new Error("ownership conflict"); } } as unknown as RouterEnv["FACTORY_DEPLOYER"];
  await sync.start([{ repo: "acme/api", removed: true }]);
  for (let i = 0; i < 13; i++) {
    t.mock.timers.tick(alarm()! - Date.now());
    await fire();
  }
  assert.equal(alarm(), undefined);
  assert.match((await (await deploys(kv)).list())[0]!.status.error!, /ownership conflict/);
});

test("the build object serializes checks and remembers success across a restart even if KV is stale", async () => {
  const { sync, object, env, kv } = await syncObject();
  const checks: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  env.CHANNEL = { writeCheck: async (_repo: string, _ref: string, { state }: { state: string }) => {
    if (state === "queued") await gate;
    checks.push(state);
  } };
  const build = { ref: "abc", commit: "attempt", at: "now" };
  const queued = sync.recordBuild("acme/api", "dev", { ...build, state: "queued" });
  const success = sync.recordBuild("acme/api", "dev", { ...build, state: "success" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(checks, []);
  release();
  await Promise.all([queued, success]);
  await kv.delete("builds/acme/api/dev");
  await object().recordBuild("acme/api", "dev", { ...build, state: "queued" });
  assert.deepEqual(checks, ["queued", "success"]);
});

test("the deploy log keeps each build under its own key, and lists them with their repo's deploy", async () => {
  const kv = memoryKv();
  const log = await deploys(kv);
  await log.put("Acme/API", { state: "deployed", ref: "abc", at: "now" });
  await log.putBuild("Acme/API", "dev", { state: "queued", ref: "abc", at: "now" });
  await log.putBuild("acme/api", "ci", { state: "success", ref: "old", at: "then" });
  await log.put("acme/web", { state: "failed", at: "now" });
  assert.deepEqual(kv.keys(), ["builds/acme/api/ci", "builds/acme/api/dev", "deploys/acme/api", "deploys/acme/web"]);
  assert.deepEqual((await log.build("acme/api", "dev"))?.state, "queued");
  assert.deepEqual(await log.list(), [
    {
      repo: "Acme/API",
      status: { state: "deployed", ref: "abc", at: "now" },
      builds: { ci: { state: "success", ref: "old", at: "then" }, dev: { state: "queued", ref: "abc", at: "now" } },
    },
    { repo: "acme/web", status: { state: "failed", at: "now" }, builds: {} },
  ]);

  assert.deepEqual(await log.repos(), ["acme/api", "acme/web"]);

  await log.pruneBuilds("Acme/API", ["dev"]);
  assert.deepEqual(kv.keys(), ["builds/acme/api/dev", "deploys/acme/api", "deploys/acme/web"]);

  await log.remove("acme/api");
  assert.deepEqual(kv.keys(), ["deploys/acme/web"]);
});

test("the session store keeps each session's record under its ID for 30 days, and lists a repo's sessions from the repo's own keys", async () => {
  const kv = memoryKv();
  const store = (await routerStore({ FACTORY_KV: kv } as unknown as RouterEnv)).sessions!;
  const record = { id: "k7m2q9", repo: "Acme/API", conversation: "c1", agent: "coder", container: "dev", instance: "scratch:c1" };
  await store.put(record);
  assert.deepEqual(kv.keys(), ["session-repos/acme/api/k7m2q9", "sessions/k7m2q9"]);
  assert.equal(kv.ttls.get("sessions/k7m2q9"), 30 * 24 * 60 * 60);
  assert.equal(kv.ttls.get("session-repos/acme/api/k7m2q9"), 30 * 24 * 60 * 60);
  assert.deepEqual(await store.get("k7m2q9"), record);
  assert.equal(await store.get("other"), undefined);
  await store.put({ ...record, id: "p3x8w1", repo: "acme/web" });
  await store.put({ ...record, id: "q4y9z2", repo: "acme/api-two" });
  assert.deepEqual(await store.list!("acme/api"), [record]);
  // A list entry whose record has expired lists nothing.
  await kv.delete("sessions/k7m2q9");
  assert.deepEqual(await store.list!("acme/api"), []);
});
