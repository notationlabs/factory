import assert from "node:assert/strict";
import { test } from "node:test";
import type { FactoryStatus } from "@notation/factory/router";
import { type RouterEnv, routerStore } from "./router-store.ts";
import { importWorker } from "./test/worker-import.ts";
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
  const { RepoSync } = await importWorker(() => import("./repo-sync.ts"));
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
  const sync = new RepoSync({ storage }, env);
  const fire = async () => {
    assert.ok(alarm !== undefined);
    alarm = undefined;
    await sync.alarm();
  };
  return { sync, env, kv, fire, alarm: () => alarm };
};

const deployQueue = async (deploy: (ref: string) => Promise<void> = async () => {}) => {
  const queue = await syncObject();
  const refs: string[] = [];
  const statuses: FactoryStatus[] = [];
  let head = "current";
  queue.env.CHANNEL = {
    read: async (_repo: string, _dir: string, ref?: string) => ({ ref: ref ?? head, files: {} }),
    writeStatus: async (_repo: string, status: FactoryStatus) => statuses.push(status),
  };
  queue.env.FACTORY_DEPLOYER = { deploy: async (_repo, source) => {
    refs.push(source.ref);
    await deploy(source.ref);
    return { state: "deployed", ref: source.ref, at: "now" };
  } } as RouterEnv["FACTORY_DEPLOYER"];
  return { ...queue, refs, statuses, push: (ref: string) => { head = ref; } };
};

test("a late webhook and a hub sync deploy the current default branch once", async () => {
  const { sync, fire, refs, alarm } = await deployQueue();
  await sync.start([{ repo: "acme/api" }, { repo: "acme/api", ref: "current" }]);
  await sync.start([{ repo: "Acme/API", ref: "older" }]);

  await fire();

  assert.deepEqual(refs, ["current"]);
  assert.equal(alarm(), undefined);
});

test("a push arriving during deployment gets its own turn", async () => {
  const { sync, fire, refs, push } = await deployQueue(async (ref) => {
    if (ref !== "current") return;
    push("next");
    await sync.start([{ repo: "acme/api", ref: "next" }]);
  });

  await sync.start([{ repo: "acme/api" }]);
  await fire();
  await fire();

  assert.deepEqual(refs, ["current", "next"]);
});

test("a transient error appears in the log while the queue waits to retry the latest source", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, fire, kv, statuses, push, alarm } = await deployQueue(async (ref) => {
    if (ref === "current") throw new Error("Container unavailable");
  });
  await sync.start([{ repo: "acme/api" }]);
  await fire();
  const [attempt] = await (await deploys(kv)).list();
  assert.equal(attempt!.status.error, "Container unavailable");
  assert.equal(attempt!.status.ref, "current");
  assert.deepEqual(statuses, []);

  push("next");
  t.mock.timers.tick(alarm()! - Date.now());
  await fire();

  assert.deepEqual(statuses.map(({ ref, state }) => [ref, state]), [["next", "deployed"]]);
  assert.equal(alarm(), undefined);
});

test("exhausted retries report the commit that the deployer read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, fire, statuses, alarm } = await deployQueue(async () => { throw new Error("busy"); });
  await sync.start([{ repo: "acme/api", ref: "old" }]);
  for (let i = 0; i < 13; i++) {
    t.mock.timers.tick(alarm()! - Date.now());
    await fire();
  }

  assert.deepEqual(statuses.map(({ ref, error }) => [ref, error]), [["current", "busy"]]);
  assert.equal(alarm(), undefined);
});

test("a blocked removal retries after other work", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, env, kv, fire, alarm } = await syncObject();
  const removed: string[] = [];
  env.CHANNEL = { repos: async () => [] };
  env.FACTORY_DEPLOYER = { remove: async (repo: string) => {
    removed.push(repo);
    if (removed.length === 1) {
      await sync.start([{ repo: "acme/web", removed: true }]);
      throw new Error("active build");
    }
  } } as RouterEnv["FACTORY_DEPLOYER"];
  await sync.start([{ repo: "acme/api", removed: true }]);
  await fire();
  assert.match((await (await deploys(kv)).list())[0]!.status.error!, /active build/);
  await fire();
  const due = alarm();
  assert.ok(due! > Date.now());
  await sync.start([{ repo: "Acme/API", removed: true }]);
  assert.equal(alarm(), due);
  t.mock.timers.tick(alarm()! - Date.now());
  await fire();
  assert.deepEqual(removed, ["acme/api", "acme/web", "acme/api"]);
  assert.deepEqual(await (await deploys(kv)).list(), []);
});

test("a removal retry leaves a repo alone if the hub regained access", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { sync, env, fire, alarm } = await syncObject();
  const accessible: string[] = [];
  const remove = t.mock.fn(async () => { throw new Error("active build"); });
  env.CHANNEL = { repos: async () => accessible };
  env.FACTORY_DEPLOYER = { remove } as unknown as RouterEnv["FACTORY_DEPLOYER"];
  await sync.start([{ repo: "acme/restored", removed: true }]);
  await fire();
  accessible.push("Acme/Restored");
  t.mock.timers.tick(alarm()! - Date.now());
  await fire();

  assert.equal(remove.mock.callCount(), 1);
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

for (const removal of ["prune", "remove"]) {
  test(`after ${removal} a re-added container starts with a fresh check`, async () => {
    const log = await deploys(memoryKv());
    await log.putBuild("acme/api", "dev", { state: "success", ref: "abc", at: "then" });

    if (removal === "prune") await log.pruneBuilds("acme/api", []);
    else await log.remove("acme/api");

    assert.equal(await log.build("acme/api", "dev"), undefined);
    await log.putBuild("acme/api", "dev", { state: "queued", ref: "abc", at: "now" });
    assert.equal((await log.build("acme/api", "dev"))?.state, "queued");
  });
}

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
