import assert from "node:assert/strict";
import { test } from "node:test";
import { SpriteMachine, spriteSize } from "./sprite-machine.ts";

const MINUTE = 60_000;

/** An instance on a fake Fly.io, with a clock that only moves when the instance waits or the test says so. */
const world = () => {
  const storage = new Map<string, unknown>();
  const sprites = new Set<string>();
  const state = { now: 0, answers: true, active: 1, deletes: true };
  const send = async (input: unknown, init: RequestInit = {}) => {
    const { host, pathname } = new URL(String(input));
    if (host !== "api.sprites.dev") {
      if (!state.answers || !sprites.size) return new Response("", { status: 502 });
      return Response.json({ active: state.active });
    }
    const name = pathname.split("/")[3]!;
    if (init.method === "POST") {
      const created = JSON.parse(String(init.body)).name;
      if (sprites.has(created)) return Response.json({ code: "already_exists" }, { status: 409 });
      sprites.add(created);
      return Response.json({});
    }
    if (init.method === "DELETE") {
      if (!state.deletes) return Response.json({ error: "try later" }, { status: 503 });
      return new Response(null, { status: sprites.delete(name) ? 204 : 404 });
    }
    return sprites.has(name) ? Response.json({ url: "https://sprite.example", status: "running" }) : new Response("", { status: 404 });
  };
  const machine = () =>
    new SpriteMachine({
      storage: {
        get: async (key) => structuredClone(storage.get(key)),
        put: async (key, value) => storage.set(key, structuredClone(value)),
        delete: async (key) => storage.delete(key),
      },
      access: async () => ({ token: "t", image: "i", imageAuth: "a", services: [] }),
      id: "id",
      entrypoint: "",
      size: { cpus: 1, memoryGb: 1, diskGb: 4 },
      sleepAfterMs: 10 * MINUTE,
      send: send as typeof fetch,
      now: () => state.now,
      wait: async (ms) => void (state.now += ms),
    });
  const start = (from = machine()) => from.start("https://outpost.example", { runtimes: [], repo: "acme/api", job: false }, 5 * MINUTE);
  return { storage, sprites, state, machine, start };
};

test("a Sprite that never answers is deleted, and the start fails", async () => {
  const { sprites, state, storage, start } = world();
  state.answers = false;
  await assert.rejects(start(), /wasn't ready after 5 minutes/);
  assert.equal(sprites.size, 0);
  assert.equal(storage.size, 0);
});

test("an object that restarted while its Sprite started takes the same Sprite", async () => {
  const { sprites, storage, start } = world();
  await start();
  const { url, ready, ...saved } = storage.get("sprite") as Record<string, unknown>;
  storage.set("sprite", saved);
  await start();
  assert.deepEqual([...sprites], [saved.name]);
  assert.equal((storage.get("sprite") as { ready: boolean }).ready, true);
});

test("a Sprite that Fly.io lost is replaced by the next run", async () => {
  const { sprites, start } = world();
  await start();
  const [first] = sprites;
  sprites.clear();
  await start();
  assert.equal(sprites.size, 1);
  assert.notEqual([...sprites][0], first);
});

test("a check deletes a Sprite that has had no work for sleepAfter", async () => {
  const { sprites, state, machine, start } = world();
  await start();
  state.now += 60 * MINUTE;
  assert.equal(await machine().check(), true, "it has work");
  state.active = 0;
  state.now += 9 * MINUTE;
  assert.equal(await machine().check(), true);
  state.now += MINUTE;
  assert.equal(await machine().check(), false);
  assert.equal(sprites.size, 0);
});

test("a check deletes a Sprite that hasn't answered for 5 minutes, and tries again if Fly.io refuses", async () => {
  const { sprites, state, machine, start } = world();
  await start();
  state.answers = false;
  state.now += 4 * MINUTE;
  assert.equal(await machine().check(), true);
  state.now += MINUTE;
  state.deletes = false;
  await assert.rejects(machine().check(), /503: try later/);
  assert.equal(await machine().running(), true);
  state.deletes = true;
  assert.equal(await machine().check(), false);
  assert.equal(sprites.size, 0);
});

test("a Sprite is at least as large as the container's instance type", () => {
  assert.deepEqual(spriteSize("standard-4"), { cpus: 4, memoryGb: 12, diskGb: 20 });
  assert.deepEqual(spriteSize({ vcpu: 0.5, memory_mib: 1536, disk_mb: 2500 }), { cpus: 1, memoryGb: 1.5, diskGb: 3 });
  assert.throws(() => spriteSize({ vcpu: 4, memory_mib: 65536, disk_mb: 20000 }), /at most 16 vCPUs, 32 GiB/);
});
