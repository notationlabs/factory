import assert from "node:assert/strict";
import type { RouterEnv } from "../router-store.ts";
import type { KVNamespace } from "../types.ts";
import { importWorker } from "./worker-import.ts";

export const memoryKv = (): KVNamespace & { keys(): string[]; ttls: Map<string, number | undefined> } => {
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

export const syncObject = async () => {
  const { RepoSync } = await importWorker(() => import("../repo-sync.ts"));
  const kv = memoryKv();
  await kv.put("config", JSON.stringify({
    connections: { "fake/main": { provider: "fake", channel: "CHANNEL" } },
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
