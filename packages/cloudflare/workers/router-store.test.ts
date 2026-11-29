import assert from "node:assert/strict";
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
