import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, test } from "node:test";
import { convertV4MiniflareOptions, Miniflare, Response as WorkerResponse } from "miniflare";
import { rolldown } from "rolldown";

// An outpost Worker in workerd whose container runs as a Sprite. Fly.io is a fake, and a Sprite is the real supervisor
// in a process on this machine. Its runner is a stub that keeps what it gets, and makes the requests that it's told to.

const RUNNER = `
const hosts = "http://127.0.0.1:" + process.env.TEST_HOSTS_PORT;
const runs = [];
let active = 1;
Bun.serve({ port: Number(process.env.FACTORY_RUNNER_PORT), async fetch(request) {
  const { pathname } = new URL(request.url);
  if (pathname === "/status") return Response.json({ active, runtimes: ["claude"], running: runs.map(({ id }) => id) });
  if (pathname === "/runs") { runs.push(await request.json()); return new Response(null, { status: 202 }); }
  const { host, path, method = "GET", body, headers = {}, exit, idle, env, count } = await request.json();
  if (exit) setTimeout(() => process.exit(0), 50);
  if (idle) active = 0;
  if (env) return Response.json(process.env);
  if (count) return Response.json(runs.length);
  if (!host) return Response.json({});
  const response = await fetch(hosts + path, { method, body, headers: { ...headers, host } });
  return Response.json({ status: response.status, text: await response.text() });
}});
`;

const bundle = async () => {
  const stub = resolve(import.meta.dirname, "containers-stub.ts");
  const build = await rolldown({
    input: resolve(import.meta.dirname, "sprite-world.ts"),
    platform: "node",
    external: [/^cloudflare:/, /^node:/],
    logLevel: "silent",
    plugins: [
      {
        name: "stubs",
        resolveId: (id) => (id === "@cloudflare/containers" ? stub : id === "factory:runner" ? id : null),
        load: (id) => (id === "factory:runner" ? 'export default "the runner";' : null),
      },
    ],
  });
  const { output } = await build.generate({ format: "esm", codeSplitting: false });
  await build.close();
  return output[0].code;
};

type Sprite = { body: any; process: ChildProcess; port: number; hostsFile: string };

const freePort = async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
};

const dir = mkdtempSync(join(tmpdir(), "factory-sprites-"));
const sprites = new Map<string, Sprite>();
const created: any[] = [];
const replies: any[] = [];
let refuse: { status: number; body: unknown } | undefined;

const startSprite = async (body: any) => {
  const [port, hostsPort, runnerPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const { argv, env } = body.services.http.process;
  const hostsFile = join(dir, body.name);
  const child = spawn(argv[0], argv.slice(1), {
    env: {
      ...process.env,
      ...env,
      FACTORY_MACHINE_ENTRYPOINT: RUNNER,
      FACTORY_MACHINE_HOSTS: hostsFile,
      FACTORY_MACHINE_HOSTS_PORT: String(hostsPort),
      FACTORY_MACHINE_PORT: String(port),
      FACTORY_RUNNER_PORT: String(runnerPort),
      TEST_HOSTS_PORT: String(hostsPort),
    },
    stdio: ["ignore", "ignore", "inherit"],
    // A Sprite ends with all of its processes, so the supervisor and its runner get a group that can be killed.
    detached: true,
  });
  sprites.set(body.name, { body, process: child, port, hostsFile });
};

const removeSprite = (name: string) => {
  const sprite = sprites.get(name);
  try {
    if (sprite) process.kill(-sprite.process.pid!, "SIGKILL");
  } catch {
    // All of its processes have ended.
  }
  return sprites.delete(name);
};

/** Everything that the Worker asks of the internet. */
const internet = async (request: any) => {
  const url = new URL(request.url);
  const json = (status: number, body: unknown) => new WorkerResponse(JSON.stringify(body), { status });
  if (url.host === "api.sprites.dev") {
    assert.equal(request.headers.get("authorization"), "Bearer fly-token");
    assert.equal(request.headers.get("sprites-api-version"), "2026-12-01");
    const name = url.pathname.slice("/v1/sprites/".length);
    if (request.method === "POST") {
      const body = (await request.json()) as any;
      created.push(body);
      if (refuse) return json(refuse.status, refuse.body);
      await startSprite(body);
      return json(201, { name: body.name });
    }
    if (request.method === "DELETE") return removeSprite(name) ? new WorkerResponse(null, { status: 204 }) : json(404, { error: "not found" });
    return sprites.has(name) ? json(200, { url: `https://${name}.sprites.app`, status: "running" }) : json(404, { error: "not found" });
  }
  if (url.host.endsWith(".sprites.app")) {
    // The URL is private, and Fly.io removes its token from the request.
    if (request.headers.get("authorization") !== "Bearer fly-token") return json(401, {});
    request.headers.delete("authorization");
    const sprite = sprites.get(url.host.split(".")[0]!);
    if (!sprite) return json(404, {});
    try {
      const response = await fetch(`http://127.0.0.1:${sprite.port}${url.pathname}`, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        ...(request.method === "POST" && { body: await request.text() }),
      });
      return new WorkerResponse(await response.text(), { status: response.status });
    } catch {
      return json(502, {});
    }
  }
  if (url.host === "hub.example") {
    if (url.pathname === "/reply") replies.push(await request.json());
    return json(200, {});
  }
  return json(500, { error: `Unexpected request to ${url}` });
};

const code = await bundle();
const port = await freePort();
/** The same Worker, URL and storage, with or without the setting that runs its container on Fly.io. */
const options = (sprite: boolean) => ({
  ...convertV4MiniflareOptions({
    port,
    name: "outpost",
    modules: [{ type: "ESModule", path: "outpost.js", contents: code }],
    compatibilityDate: "2026-10-12",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { OUTPOSTS: { className: "OutpostContainer", useSQLite: true } },
    serviceBindings: { DEPLOYER: { name: "outpost", entrypoint: "Hub" }, SERVICES: { name: "outpost", entrypoint: "Hub" } },
    bindings: {
      WORKER_NAME: "outpost-1",
      REPO: "acme/api",
      CONTAINER: "dev",
      RUNTIMES: ["claude"],
      SLEEP_AFTER: "1s",
      MAX_INSTANCES: "1",
      ...(sprite && { SPRITE: { cpus: 4, memoryGb: 12, diskGb: 20 } }),
    },
    outboundService: internet,
  } as any),
  resourcePersistencePath: join(dir, "storage"),
});
const mf = new Miniflare(options(true));
const origin = (await mf.ready).origin;

after(async () => {
  for (const name of sprites.keys()) removeSprite(name);
  await mf.dispose();
  rmSync(dir, { recursive: true, force: true });
});

const until = async (condition: () => unknown, what: string) => {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise((done) => setTimeout(done, 25))) if (await condition()) return;
  assert.fail(`Waited too long for ${what}.`);
};

afterEach(async () => {
  refuse = undefined;
  // The object notices that its Sprite is gone when it next asks for it, and a supervisor that ends says so itself.
  for (const sprite of sprites.values()) sprite.process.kill("SIGTERM");
  await until(() => sprites.size === 0, "the Sprites to be deleted");
  created.length = replies.length = 0;
});

const post = async (id: string, path = "jobs") => {
  const run = {
    id,
    repo: "acme/api",
    container: "dev",
    agent: { id: "builder", runtime: "claude" },
    runtimes: ["claude"],
    conversation: { id: "c1" },
    reply: { url: "https://hub.example/reply", ticket: "t", signature: "s" },
    ...(path === "jobs" && { job: { secrets: ["DB"] } }),
  };
  const response = await fetch(`${origin}/${path}`, { method: "POST", headers: { "x-factory-timestamp": String(Date.now()) }, body: JSON.stringify(run) });
  assert.equal(response.status, 202);
};

const onlySprite = () => [...sprites.values()][0]!;

/** Has the runner do something, through the supervisor. */
const ask = async (command: object, token = onlySprite().body.services.http.process.env.FACTORY_MACHINE_TOKEN) =>
  fetch(`http://127.0.0.1:${onlySprite().port}/do`, { method: "POST", headers: { "x-factory-machine": token }, body: JSON.stringify(command) });

const delivered = async () => {
  await until(async () => {
    const response = sprites.size && (await ask({ count: true }).catch(() => undefined));
    return response && response.ok && (await response.json()) === 1;
  }, "the run to reach the runner");
};

test("a run starts a Sprite with the container's image and size, and without the run's credentials in Fly.io's config", async () => {
  await post("run-1");
  await delivered();
  const [{ config, services, ...rest }] = created;
  assert.deepEqual(config, {
    image_url: "registry.example/outpost-1@sha256:1",
    image_auth: "bG9naW4=",
    init: "none",
    max_cpus: 4,
    max_ram_gb: 12,
    max_disk_gb: 20,
    ephemeral_disk: true,
    idle_timeout_ms: 900_000,
  });
  // A token that is limited to some Sprites may not set labels or make a URL public.
  assert.deepEqual(Object.keys(rest), ["name"]);
  assert.match(rest.name, /^factory-[0-9a-f-]{36}$/);
  assert.equal(services.http.restart, "never");
  assert.doesNotMatch(JSON.stringify(created), /s3cret|fly-token/);

  const env = (await (await ask({ env: true })).json()) as Record<string, string>;
  assert.equal(env.SECRET, "s3cret");
  assert.equal(env.FACTORY_EXIT_AFTER_JOB, "1");
  assert.deepEqual(JSON.parse(env.ASKED!), { runtimes: ["claude"], repo: "acme/api", requested: ["DB"] });
  assert.deepEqual(Object.keys(env).filter((name) => name.startsWith("FACTORY_MACHINE_")), [], "the runner doesn't get the Sprite's token");
  assert.match(readFileSync(onlySprite().hostsFile, "utf8"), /^127\.0\.0\.1 state\.factory runner\.factory drafts\.factory$/m);
});

test("a program in the Sprite reaches the state store, the runner's source and the hub's services", async () => {
  await post("run-2");
  await delivered();
  const call = async (command: object) => (await (await ask(command)).json()) as { status: number; text: string };
  const key = "/jobs/run-2/session.tar.gz";
  const saved = "x".repeat(300_000);
  assert.equal((await call({ host: "state.factory", path: key, method: "PUT", body: saved })).status, 204);
  assert.equal((await call({ host: "state.factory", path: "/jobs/other/session.tar.gz", method: "PUT", body: "x" })).status, 403);
  assert.deepEqual(await call({ host: "runner.factory", path: "/runner.ts" }), { status: 200, text: "the runner" });
  assert.equal((await call({ host: "other.factory", path: "/" })).status, 404);

  const answer = await call({
    host: "drafts.factory",
    path: "/a?b=1",
    method: "POST",
    body: "hello",
    headers: { "x-factory-repo": "evil/repo", authorization: "Bearer own" },
  });
  const { url, headers, body } = JSON.parse(answer.text);
  assert.equal(url, "http://drafts.factory/a?b=1");
  assert.equal(body, "hello");
  assert.equal(headers["x-factory-repo"], "acme/api");
  assert.equal(headers.authorization, "Bearer own");
  assert.equal(headers["x-factory-machine"], undefined);
});

test("the Sprite and the Worker refuse a request without the Sprite's token, and give the credentials only once", async () => {
  await post("run-3");
  await delivered();
  const token = onlySprite().body.services.http.process.env.FACTORY_MACHINE_TOKEN as string;
  assert.equal((await ask({ env: true }, "wrong")).status, 403);
  const machine = (path: string, value: string) => fetch(`${origin}${path}`, { method: "POST", headers: { "x-factory-machine": value } });
  for (const wrong of ["", "x", `${token.split(".")[0]}.wrong`, `${"0".repeat(64)}.${token.split(".")[1]}`]) {
    assert.equal((await machine("/machine/start", wrong)).status, 403);
    assert.equal((await machine("/machine/hosts/runner.factory/runner.ts", wrong)).status, 403);
  }
  assert.equal((await machine("/machine/start", token)).status, 409);
});

test("the Sprite is deleted as soon as the job's runner ends", async () => {
  await post("run-4");
  await delivered();
  const token = onlySprite().body.services.http.process.env.FACTORY_MACHINE_TOKEN as string;
  await ask({ exit: true });
  await until(() => sprites.size === 0, "the Sprite to be deleted");
  const source = () => fetch(`${origin}/machine/hosts/runner.factory/runner.ts`, { headers: { "x-factory-machine": token } });
  // The Worker forgets the token just after Fly.io has deleted the Sprite.
  await until(async () => (await source()).status === 403, "the token to end with the Sprite");
});

test("a Sprite without work is deleted after sleepAfter", async () => {
  await post("run-5", "runs");
  await delivered();
  await new Promise((done) => setTimeout(done, 1500));
  assert.equal(sprites.size, 1, "it stays while the runner has work");
  await ask({ idle: true });
  await until(() => sprites.size === 0, "the Sprite to be deleted");
});

test("a run waits while all places are taken, and then gets a Sprite", async () => {
  await post("run-6");
  await delivered();
  await post("run-7");
  await until(() => replies.length, "the notice");
  assert.match(replies[0].text, /No instance of the container `dev` is free/);
  assert.equal(created.length, 1);
  await ask({ exit: true });
  await until(() => created.length === 2, "the second Sprite");
  await delivered();
});

test("a run waits while Fly.io has no room", async () => {
  refuse = { status: 429, body: { error: { code: "org_limit_exceeded", message: "Too many run." } } };
  await post("run-8");
  await until(() => replies.length, "the notice");
  assert.match(replies[0].text, /is free/);
  refuse = undefined;
  await delivered();
});

test("a refused token fails the run with what to do", async () => {
  refuse = { status: 401, body: { error: "unauthorized" } };
  await post("run-9");
  await until(() => replies.length, "the failure");
  assert.match(replies[0].text, /Sprites token, which has expired or was revoked\. Deploy the hub with a new token/);
  assert.equal(replies[0].done, true);
});

test("a run on a Sprite finishes there after the hub moves its container back to Cloudflare", async () => {
  await post("run-10");
  await delivered();
  await mf.setOptions(options(false));
  const { origin: moved } = await mf.ready;
  assert.equal(moved, origin);
  await ask({ host: "state.factory", path: "/jobs/run-10/session.tar.gz", method: "PUT", body: "saved" })
    .then((response) => response.json())
    .then((answer) => assert.equal((answer as { status: number }).status, 204));
  await ask({ exit: true });
  await until(() => sprites.size === 0, "the Sprite to be deleted");
});

test("a run that waits for room on Cloudflare starts on Fly.io after the hub moves its container there", async () => {
  await post("run-11");
  await until(() => replies.length, "the notice");
  assert.equal(created.length, 0);
  await mf.setOptions(options(true));
  await delivered();
  assert.equal(created[0].services.http.process.env.FACTORY_MACHINE_URL, origin);
});
