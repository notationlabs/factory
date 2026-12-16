import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { functionBuildOptions } from "@notation/build";
import { rolldown } from "rolldown";
import { COMPATIBILITY_DATE } from "../implementations/code.ts";
import { sendDeployment } from "./deployment/client.ts";
import { type Deployment, journal } from "./deployment/protocol.ts";
import { deploymentServer } from "./deployment/server.ts";

const job: Deployment = {
  action: "destroy", repo: "owner/repo",
  target: { accountId: "account", namespace: "ns", prefix: "test", deployer: "deploy", routerWorker: "router", compatibilityDate: "2026-06-01" },
};

const listen = async (t: TestContext, server: Server) => {
  server.listen(0, "127.0.0.1");
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
};

test("a warm deployment server terminates a stalled upstream call before retrying with rotated credentials", { timeout: 10_000 }, async (t) => {
  const upstream = createServer();
  const url = await listen(t, upstream);
  const entry = new URL(`data:text/javascript,${encodeURIComponent(`
    import { workerData, parentPort } from "node:worker_threads";
    if (workerData.repo === "stalled") await fetch(process.env.FACTORY_OUTPOST_STATE_URL);
    const version = workerData.repo;
    const ok = process.env.CLOUDFLARE_BUILDS_TOKEN === "build-" + version &&
      process.env.FACTORY_OUTPOST_STATE_TOKEN === "state-" + version && !("stateToken" in workerData);
    parentPort.postMessage(ok ? { builds: [] } : { error: "stale credentials" });
  `)}`);
  const server = await listen(t, deploymentServer(1000, entry));
  let version = "before";
  const credentials = async () => ({ url, stateToken: `state-${version}`, buildsToken: `build-${version}` });
  const statuses: number[] = [];
  const send = async (request: Request) => {
    const response = await fetch(`${server}/deployment`, request);
    statuses.push(response.status);
    if (response.status === 409) version = "after";
    return response;
  };
  assert.deepEqual(await sendDeployment({ ...job, repo: version }, credentials, send), []);
  const started = once(upstream, "request");
  const stalled = assert.rejects(sendDeployment({ ...job, repo: "stalled" }, credentials, send), /timed out/);
  const [request] = await started;
  const closed = once(request.socket, "close");
  const retry = sendDeployment({ ...job, repo: "after" }, credentials, send);
  await Promise.all([stalled, closed, retry]);
  assert.equal(statuses[1], 409);
  assert.deepEqual(statuses.filter((status) => status !== 409), [200, 504, 200]);
});

test("a persistently busy server gets bounded retries", async (t) => {
  const delays: number[] = [];
  t.mock.method(globalThis, "setTimeout", (resume: () => void, delay: number) => {
    delays.push(delay);
    resume();
  });
  const credentials = async () => ({ url: "https://state.test", stateToken: "test-state", buildsToken: "test-build" });
  const send = async () => new Response("still running", { status: 409 });
  await assert.rejects(sendDeployment(job, credentials, send), /still running/);
  assert.deepEqual(delays, [500, 1000, 2000, 4000, 8000, 16000]);
});

test("the Node entrypoint reports invalid state configuration without echoing private request data", async (t) => {
  const server = await listen(t, deploymentServer());
  const credentials = async () => ({ url: "invalid", stateToken: "test-state", buildsToken: "test-build" });
  await assert.rejects(sendDeployment(job, credentials, (request) => fetch(`${server}/deployment`, request)), /state.url/);
  const response = await fetch(`${server}/deployment`, { method: "POST", body: "test-state" });
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /test-state/);
});

const loadDeployer = async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@cloudflare/containers") return {
        shortCircuit: true,
        url: "data:text/javascript,export class Container { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
      if (specifier === "factory:dockerfile") return { shortCircuit: true, url: "data:text/javascript,export default ''" };
      return next(specifier, context);
    },
  });
  return import("../workers/outpost-deployment.ts").finally(() => hooks.deregister());
};

test("an empty index cannot release the hub's deployer while Artifacts has untracked repos", async (t) => {
  const { OutpostDeployment } = await loadDeployer();
  const records = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => records.get(key),
    put: async (key: string, value: unknown) => records.set(key, value),
    delete: async (key: string) => records.delete(key),
    list: async () => new Map(),
  };
  const env = {
    FACTORY_KV: {
      get: async () => ({ ...job.target, router: "https://router.example", sleepAfter: "5m" }),
      list: async () => ({ keys: [], list_complete: true }),
    },
    OUTPOST_STATE_URL: "https://state.example",
    CLOUDFLARE_BUILDS_TOKEN: { get: async () => "test-token" },
  };
  const deployer = new OutpostDeployment({ storage } as never, env as never);
  let result: unknown = [{ name: "untracked" }];
  t.mock.method(globalThis, "setTimeout", (resume: () => void) => resume());
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "GET");
    assert.equal(new URL(url).pathname, "/client/v4/accounts/account/artifacts/namespaces/ns/repos");
    return Response.json({ success: true, result });
  });
  const command = { action: "destroy", prefix: job.target.prefix, at: Date.now() } as const;
  await assert.rejects(deployer.step(command), /still contains repositories/);
  await assert.rejects(deployer.apply({ remove: true, repo: job.repo }), /removing its outposts/);
  result = {};
  await assert.rejects(deployer.step(command), /Invalid Artifacts repo list/);
  result = [];
  assert.deepEqual(await deployer.step(command), { done: true });
  assert.ok(records.get("draining"));
  await deployer.step({ ...command, action: "adopt" });
  assert.ok(!records.has("draining"));
});

test("the private builds.factory route forwards the Node journal operation to the hub's BuildWatch", async (t) => {
  const { OutpostDeployment } = await loadDeployer();
  const operation = { op: "read", worker: "example" } as const;
  const env = { BUILDS: {
    idFromName: (name: string) => name,
    get(id: string) {
      assert.equal(id, "builds");
      return { journal(input: unknown) { assert.deepEqual(input, operation); return { hash: "saved" }; } };
    },
  } };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = new Request(url, init);
    assert.equal(request.method, "POST");
    const handler = OutpostDeployment.outboundByHost![new URL(url).host];
    return handler(request, env, { containerId: "test", className: "OutpostDeployment" });
  });
  assert.deepEqual(await journal(operation), { hash: "saved" });
});

test("workerd routes the deployment Container's private journal through ContainerProxy to BuildWatch", async (t) => {
  const options = functionBuildOptions("workerd");
  const bundle = await rolldown({
    ...options.input, input: join(import.meta.dirname, "../workers/deployer.ts"),
    plugins: [options.input.plugins, {
      name: "test-outpost-inputs",
      resolveId(id) { if (id === "factory:dockerfile" || id === "factory:runner-modules") return id; },
      load(id) { if (id.startsWith("factory:")) return "export default ''"; },
    }],
  });
  const { output } = await bundle.generate({ ...options.output, codeSplitting: false });
  await bundle.close();
  const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.resolve("wrangler"))("miniflare");
  const hub = new Miniflare(convertV4MiniflareOptions({
    name: "deployer", host: "127.0.0.1", port: 0, cf: false, modulesRoot: import.meta.dirname,
    modules: [
      { type: "ESModule", path: join(import.meta.dirname, "test.mjs"), contents: `
        import { ContainerProxy, OutpostDeployment, BuildWatch } from "./deployer.mjs";
        export { ContainerProxy, BuildWatch };
        export default { async fetch(request, env, ctx) {
          const props = { containerId: "test", className: OutpostDeployment.name, enableInternet: false };
          return ctx.exports.ContainerProxy({ props }).fetch(request);
        } };` },
      { type: "ESModule", path: join(import.meta.dirname, "deployer.mjs"), contents: output[0].code },
    ],
    compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    durableObjects: { BUILDS: { className: "BuildWatch", useSQLite: true } },
  }));
  t.after(() => hub.dispose());
  await hub.ready;
  const post = (host: string, operation: unknown) => hub.dispatchFetch(`http://${host}/`, { method: "POST", body: JSON.stringify(operation) });
  const worker = "probe";
  const pins = { repoId: "test-only" };
  const pin = await post("builds.factory", { op: "pin", worker, pins });
  assert.equal(pin.status, 200, await pin.text());
  const read = await post("builds.factory", { op: "read", worker });
  assert.deepEqual(await read.json(), { hash: "", pins });
  assert.equal((await post("other.invalid", { op: "read", worker })).status, 520);
});
