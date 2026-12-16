import assert from "node:assert/strict";
import { test } from "node:test";
import { type Deployment, outpostWorkerName, sourceKey, workersKey } from "../lib/deployment/protocol.ts";
import { OutpostIndex } from "./outpost-index.ts";
import type { KVNamespace } from "./types.ts";

const target = {
  accountId: "acc", prefix: "hub--test--outposts", namespace: "artifacts",
  routerWorker: "router", deployer: "deployer", compatibilityDate: "2026-10-12",
};

const fixture = () => {
  const kv = new Map<string, unknown>();
  const records = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => records.get(key),
    put: async (key: string, value: unknown) => records.set(key, value),
    delete: async (key: string) => records.delete(key),
    list: async ({ prefix }: { prefix: string }) => new Map([...records].filter(([key]) => key.startsWith(prefix))),
  };
  const namespace = {
    get: async (key: string) => kv.get(key) ?? null,
    delete: async (key: string) => void kv.delete(key),
    list: async ({ prefix, cursor = "0" }: { prefix: string; cursor?: string }) => {
      const keys = [...kv.keys()].filter((name) => name.startsWith(prefix)).map((name) => ({ name }));
      const next = Number(cursor) + 1;
      return { keys: keys.slice(Number(cursor), next), list_complete: next >= keys.length, cursor: String(next) };
    },
  } as KVNamespace;
  const open = () => new OutpostIndex(storage, namespace);
  const jobs: Deployment[] = [];
  const run = async (job: Deployment) => { jobs.push(job); return []; };
  const seed = async () => {};
  return { kv, records, open, jobs, run, seed };
};

test("the durable index imports paginated legacy inventories absent from deploy logs before the first removal", async () => {
  const { kv, records, open, jobs, run, seed } = fixture();
  for (const repo of ["acme/a", "acme/b"]) {
    const worker = await outpostWorkerName(target, repo, "dev");
    kv.set(workersKey(repo), { dev: worker });
    kv.set(sourceKey(worker), "f".repeat(64));
  }
  const step = () => open().step("destroy", target, run, seed);
  assert.equal((await step()).done, false);
  assert.equal((await step()).done, false);
  assert.deepEqual(jobs.map((job) => job.action), ["adopt", "adopt"]);
  assert.equal(records.get("draining"), true);
  assert.deepEqual(await open().repos(), ["acme/a", "acme/b"]);
  assert.equal((await step()).done, false);
  assert.deepEqual(await open().repos(), ["acme/b"]);
  assert.equal((await step()).done, false);
  assert.equal((await step()).done, true);
  assert.deepEqual(jobs.map(({ repo, action }) => [repo, action]), [
    ["acme/a", "adopt"], ["acme/b", "adopt"], ["acme/a", "destroy"], ["acme/b", "destroy"],
  ]);
});

test("the index survives interrupted adoption, deployment and destroy, with no replay of a completed adoption", async () => {
  const { kv, open, run, seed, jobs } = fixture();
  const repo = "acme/api";
  const worker = await outpostWorkerName(target, repo, "dev");
  kv.set(workersKey(repo), { dev: worker });
  const fail = async () => { throw new Error("interrupted"); };
  await assert.rejects(open().adopt(target, repo, run, fail), /interrupted/);
  await assert.rejects(open().remove(target, repo, run), /Adopt/);
  await open().adopt(target, repo, run, seed);
  await open().adopt(target, repo, fail, seed);
  assert.deepEqual(jobs.map((job) => job.action), ["adopt", "adopt"]);
  await open().adopt(target, "acme/new", run, seed);
  assert.deepEqual(await open().repos(), [repo, "acme/new"]);
  const next = { worker: await outpostWorkerName(target, repo, "ci"), container: "ci" };
  await assert.rejects(open().deploy({
    action: "deploy", repo, target, ref: "commit", sources: [{ ...next, hash: "h", files: { secret: "private" }, executables: [] }],
  }, fail), /interrupted/);
  await assert.rejects(open().remove(target, repo, fail), /interrupted/);
  assert.ok(kv.has(workersKey(repo)));
  assert.deepEqual(await open().repos(), [repo, "acme/new"]);
  await open().remove(target, repo, run);
  assert.deepEqual(jobs.at(-1)?.tracked, [{ worker, container: "dev" }, next]);
  kv.set(workersKey(repo), { dev: worker });
  await open().discover();
  assert.deepEqual(await open().repos(), ["acme/new"]);
});

test("a changed store URL, account, namespace or legacy Worker name blocks the operation", async () => {
  const { kv, open, run, seed, jobs } = fixture();
  const url = "https://state.example";
  await open().pin(target, url);
  await assert.rejects(open().pin(target, "https://other.example"));
  await assert.rejects(open().pin({ ...target, accountId: "other" }, url));
  await assert.rejects(open().pin({ ...target, namespace: "other" }, url));
  kv.set(workersKey("acme/api"), { dev: "unrelated" });
  await assert.rejects(open().step("destroy", target, run, seed), /Invalid Worker name/);
  assert.deepEqual(jobs, []);
});
