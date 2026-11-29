import assert from "node:assert/strict";
import { test } from "node:test";
import { assignSession, instanceName, noteRuntimeSession, type SessionRecord, type SessionStore } from "./sessions.ts";

const memory = (): SessionStore & { records: Map<string, SessionRecord> } => {
  const records = new Map<string, SessionRecord>();
  return {
    records,
    get: async (id) => records.get(id),
    put: async (record) => void records.set(record.id, record),
  };
};

const key = { repo: "acme/api", conversation: "github:acme/api#1", agent: "coder" };
const place = { container: "dev", instance: "worktree:issue-1" };

test("a session gets a short ID on its first dispatch, and keeps it for later dispatches", async () => {
  const store = memory();
  const first = await assignSession(store, key, place, 1000);
  assert.match(first.id, /^[0-9a-z]{6}$/);
  assert.deepEqual(first, { id: first.id, ...key, ...place, at: 1000 });
  assert.equal((await assignSession(store, key, place, 2000)).at, 2000);
  assert.equal((await assignSession(store, { ...key, repo: "Acme/API" }, place)).id, first.id);
  assert.notEqual((await assignSession(store, { ...key, agent: "reviewer" }, place)).id, first.id);
  assert.notEqual((await assignSession(store, { ...key, conversation: "github:acme/api#2" }, place)).id, first.id);
  assert.equal(store.records.size, 3);
});

test("a session whose ID another session holds takes the next free one", async () => {
  const store = memory();
  const other = await assignSession(store, { ...key, agent: "other" }, place);
  const first = await assignSession(store, key, place);
  store.records.clear();
  store.records.set(first.id, { ...other, id: first.id });
  const moved = await assignSession(store, key, place);
  assert.notEqual(moved.id, first.id);
  assert.equal((await assignSession(store, key, place)).id, moved.id);
});

test("the record follows the session's runs, and forgets the runtime's session when a run moves to another container or instance", async () => {
  const store = memory();
  const { id } = await assignSession(store, key, place, 1000);
  await noteRuntimeSession(store, id, "runtime-1", place);
  assert.equal((await assignSession(store, key, place)).runtimeSession, "runtime-1");
  const big = { container: "big", instance: place.instance };
  assert.equal((await assignSession(store, key, big)).runtimeSession, undefined);
  await noteRuntimeSession(store, id, "runtime-1", big);
  const moved = await assignSession(store, key, { container: "big", instance: "worktree:issue-2" }, 3000);
  assert.deepEqual(moved, { id, ...key, container: "big", instance: "worktree:issue-2", at: 3000 });
  assert.equal((await noteRuntimeSession(store, id, "runtime-2", { container: "big", instance: "worktree:issue-2" }))?.runtimeSession, "runtime-2");
  assert.equal(await noteRuntimeSession(store, "missing", "runtime-3", place), undefined);
});

test("a run that was dispatched to the record's earlier place doesn't write its runtime session", async () => {
  const store = memory();
  const { id } = await assignSession(store, key, place);
  const next = { container: "dev", instance: "worktree:issue-2" };
  await assignSession(store, key, next);
  // The earlier run ends after the conversation's next run was dispatched elsewhere.
  const record = await noteRuntimeSession(store, id, "old-runtime", place);
  assert.equal(record?.runtimeSession, undefined);
  assert.equal(record?.instance, next.instance);
});

test("an instance is named by its branch, or by its conversation for a scratch worktree", () => {
  assert.equal(instanceName("c1", { branch: "feature/login" }), "worktree:feature/login");
  assert.equal(instanceName("c1"), "scratch:c1");
});
