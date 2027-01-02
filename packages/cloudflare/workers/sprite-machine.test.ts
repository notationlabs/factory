import assert from "node:assert/strict";
import { test } from "node:test";
import { SpriteCapacityError, SpriteMachine, type SpriteSize, spriteSize } from "./sprite-machine.ts";

const MINUTE = 60_000;

/** An instance on a fake Fly.io, with a clock that only moves when the instance waits or the test says so. */
const world = () => {
  const storage = new Map<string, unknown>();
  const sprites = new Set<string>();
  const state = { now: 0, answers: true, active: 1, deletes: true, images: 0, token: "t" as string | undefined, places: 0, size: { cpus: 1, memoryGb: 1, diskGb: 4 } as SpriteSize | undefined, lookup: undefined as Response | undefined, refuse: undefined as Response | undefined };
  const send = async (input: unknown, init: RequestInit = {}) => {
    const { host, pathname } = new URL(String(input));
    if (host !== "api.sprites.dev") {
      if (!state.answers || !sprites.size) return new Response("", { status: 502 });
      return Response.json({ active: state.active });
    }
    const name = pathname.split("/")[3]!;
    if (init.method === "POST") {
      if (state.refuse) return state.refuse;
      const created = JSON.parse(String(init.body)).name;
      if (sprites.has(created)) return Response.json({ code: "already_exists" }, { status: 409 });
      sprites.add(created);
      return Response.json({});
    }
    if (init.method === "DELETE") {
      if (!state.deletes) return Response.json({ error: "try later" }, { status: 503 });
      return new Response(null, { status: sprites.delete(name) ? 204 : 404 });
    }
    const { lookup } = state;
    if (lookup) {
      if (lookup.status !== 401) state.lookup = undefined;
      return lookup.clone();
    }
    return sprites.has(name) ? Response.json({ url: "https://sprite.example", status: "running" }) : new Response("", { status: 404 });
  };
  let recoverAt = Infinity;
  const recover = (at: number) => void (recoverAt = at);
  const machine = () =>
    new SpriteMachine({
      storage: {
        get: async (key) => structuredClone(storage.get(key)),
        put: async (key, value) => storage.set(key, structuredClone(value)),
        delete: async (key) => storage.delete(key),
      },
      access: async () => ({ token: state.token, services: [] }),
      image: async () => (state.images++, { image: "i", imageAuth: "a" }),
      id: "id",
      entrypoint: "",
      size: state.size,
      takePlace: async () => void (state.places = 1),
      leavePlace: async () => void (state.places = 0),
      sleepAfterMs: 10 * MINUTE,
      send: send as typeof fetch,
      now: () => state.now,
      wait: async (ms) => {
        state.now += ms;
        if (state.now >= recoverAt) state.answers = true;
      },
    });
  const start = (from = machine()) => from.start("https://outpost.example", { runtimes: [], repo: "acme/api", job: false }, 5 * MINUTE);
  return { storage, sprites, state, machine, start, recover };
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

test("another run keeps a Sprite that doesn't answer for a moment, since it can be working", async () => {
  const { sprites, state, start, recover } = world();
  await start();
  const [first] = sprites;
  state.answers = false;
  recover(state.now + 2 * MINUTE);
  await start();
  assert.deepEqual([...sprites], [first]);
});

test("only a new Sprite asks for the image, which takes calls to Cloudflare's API", async () => {
  const { state, machine, start } = world();
  await start();
  await machine().check();
  await machine().fetch("http://runner/status");
  await machine().stop();
  assert.equal(state.images, 1);
});

test("a check without a token keeps the Sprite's record", async () => {
  const { state, machine, start } = world();
  await start();
  state.token = undefined;
  state.now += 60 * MINUTE;
  await assert.rejects(machine().check(), /no Fly.io token/);
  assert.equal(await machine().running(), true);
  assert.equal(await machine().manageable(), false);
});

test("the limits of Fly.io's plans count as no room, and other refusals don't", async () => {
  const { state, start } = world();
  state.refuse = Response.json({ code: "free_plan_limit", detail: "3 Sprites" }, { status: 402 });
  await assert.rejects(start(), SpriteCapacityError);
  state.refuse = Response.json({ code: "payment_required" }, { status: 402 });
  await assert.rejects(start(), (error) => !(error instanceof SpriteCapacityError));
});

/** Makes the record look as it did while the Sprite started, as if the object had restarted then. */
const restartWhileStarting = (storage: Map<string, unknown>) => {
  const { url, ready, ...saved } = storage.get("sprite") as Record<string, unknown>;
  storage.set("sprite", saved);
};

test("after a move back to Cloudflare, a run uses the Sprite that is still starting", async () => {
  const { sprites, storage, state, start } = world();
  await start();
  const [first] = sprites;
  restartWhileStarting(storage);
  state.size = undefined;
  assert.equal(await start(), true);
  assert.deepEqual([...sprites], [first]);
});

test("after a move back to Cloudflare, a run whose Sprite is gone goes to Cloudflare", async () => {
  for (const starting of [true, false]) {
    const { sprites, storage, state, machine, start } = world();
    await start();
    if (starting) restartWhileStarting(storage);
    sprites.clear();
    state.size = undefined;
    assert.equal(await start(), false);
    assert.equal(await machine().running(), false);
    assert.equal(state.places, 0);
  }
});

test("a refused token is reported at once, and after a move back to Cloudflare the run goes there", async () => {
  const { state, machine, start } = world();
  await start();
  state.answers = false;
  state.lookup = Response.json({ error: "token expired" }, { status: 401 });
  const before = state.now;
  await assert.rejects(start(), /expired or was revoked/);
  assert.equal(state.now, before);
  assert.equal(await machine().running(), true);
  state.size = undefined;
  assert.equal(await start(), false);
  assert.equal(await machine().running(), false);
});

test("a check after a long wait for the runner doesn't count the time of the wait", async () => {
  const { sprites, state, machine, start, recover } = world();
  await start();
  state.answers = false;
  recover(state.now + 4.5 * MINUTE);
  await start();
  recover(Infinity);
  state.answers = false;
  state.now += MINUTE;
  assert.equal(await machine().check(), true);
  assert.equal(sprites.size, 1);
});

test("a new Sprite stays if Fly.io is too busy to look it up at first", async () => {
  const { sprites, state, start } = world();
  state.lookup = Response.json({ code: "rate_limited" }, { status: 429 });
  assert.equal(await start(), true);
  assert.equal(sprites.size, 1);
});

test("a Sprite that replaces another has a place, and a deleted one has none", async () => {
  const { sprites, state, machine, start } = world();
  await start();
  sprites.clear();
  await start();
  assert.equal(state.places, 1);
  await machine().stop();
  assert.equal(state.places, 0);
});
