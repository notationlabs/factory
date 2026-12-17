import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { before, test, type TestContext } from "node:test";
import { functionBuildOptions } from "@notation/build";
import { rolldown } from "rolldown";
import { COMPATIBILITY_DATE } from "../implementations/code.ts";
import type { ContainerSource } from "./outpost-resources.ts";
import { testCloud } from "./test/cloud.ts";

const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.resolve("wrangler"))("miniflare");
const MINUTE = 60_000;

let code: string;

before(async () => {
  const options = functionBuildOptions("workerd");
  const bundle = await rolldown({ ...options.input, input: join(import.meta.dirname, "test/deployment-host.ts") });
  code = (await bundle.generate({ ...options.output, codeSplitting: false })).output[0].code;
  await bundle.close();
});

const start = async (t: TestContext, state: unknown = { url: "https://state.test" }) => {
  const cloud = await testCloud(t);
  const modules = (entry: string) => [
    { type: "ESModule", path: join(import.meta.dirname, "entry.mjs"), contents: entry },
    { type: "ESModule", path: join(import.meta.dirname, "host.mjs"), contents: code },
  ];
  const common = { modulesRoot: import.meta.dirname, compatibilityDate: COMPATIBILITY_DATE, compatibilityFlags: ["nodejs_compat"] };
  const mf = new Miniflare(convertV4MiniflareOptions({
    cf: false,
    workers: [
      {
        ...common,
        name: "deployer",
        modules: modules(`
          import host, { TestDeployment } from "./host.mjs";
          const secret = (value) => ({ get: async () => value });
          export class Deployment extends TestDeployment {
            constructor(ctx, env) {
              super(ctx, { ...env, FACTORY_ROOT_KEY: secret("root"), CLOUDFLARE_BUILDS_TOKEN: secret("user"), FACTORY_STATE_TOKEN: secret("state-token") });
            }
          }
          export default host;`),
        bindings: { OUTPOST_SETTINGS_KEY: "settings" },
        kvNamespaces: ["FACTORY_KV"],
        durableObjects: { OUTPOSTS: { className: "Deployment", useSQLite: true } },
        outboundService: "outbound",
      },
      {
        ...common,
        name: "outbound",
        modules: modules(`export { State, outbound as default } from "./host.mjs";`),
        bindings: { SERVER: cloud.url },
        durableObjects: { STATE: { className: "State", useSQLite: true } },
      },
    ],
  }));
  t.after(() => mf.dispose());
  const kv = await mf.getKVNamespace("FACTORY_KV", "deployer");
  await kv.put("settings", JSON.stringify({
    accountId: "acc", namespace: "ns", prefix: "hub", deployer: "deployer", router: "https://router.test", routerWorker: "router",
    compatibilityDate: COMPATIBILITY_DATE, sleepAfter: "10m", state,
  }));
  const call = async (method: string, ...args: unknown[]) => {
    const response = await mf.dispatchFetch(`http://host/${method}`, { method: "POST", body: JSON.stringify(args) });
    const { result, error } = (await response.json()) as { result: any; error?: string };
    if (error) throw new Error(error);
    return result;
  };
  const deploy = (ref: string, sources: Record<string, string>): Promise<string[]> =>
    call("deploy", "acme/api", ref, Object.entries(sources).map(([container, text]): ContainerSource => ({
      container, worker: `hub-${container}`, files: { "Dockerfile": text, ".factory/start": "#!/bin/sh\n" }, executables: [".factory/start"], hash: text,
    })));
  return { cloud, kv, deploy, destroy: () => call("destroy", "acme/api"), pass: (ms = 0) => call("pass", ms), abort: () => call("abort") };
};

const FIRST = ["create repo", "create worker", "push", "create trigger"];

for (const [name, state] of [["a remote store", undefined], ["sqlite()", "sqlite"]] as const) {
  test(`with ${name}, an outpost is created, left alone, updated and deleted`, async (t) => {
    const { cloud, deploy, destroy, pass } = await start(t, state);
    assert.deepEqual(await deploy("r1", { dev: "v1" }), ["dev"]);
    assert.deepEqual(cloud.take(), FIRST);
    assert.equal(cloud.git("-C", "hub-dev.git", "show", "main:Dockerfile"), "v1");
    assert.match(cloud.git("-C", "hub-dev.git", "ls-tree", "main:.factory"), /^100755/);

    await pass();
    assert.deepEqual(cloud.take(), ["build"]);
    await pass();
    cloud.finish("success");
    await pass();
    assert.deepEqual(cloud.takeReports(), ["dev r1 in_progress", "dev r1 success"]);

    assert.deepEqual(await deploy("r2", { dev: "v1" }), []);
    assert.deepEqual(cloud.take(), []);

    assert.deepEqual(await deploy("r3", { dev: "v2" }), ["dev"]);
    assert.deepEqual(cloud.take(), ["push", "build"]);
    cloud.finish("success");

    await destroy();
    assert.deepEqual(cloud.take(), ["delete trigger", "delete worker", "delete repo"]);

    assert.deepEqual(await deploy("r4", { dev: "v2" }), ["dev"]);
    assert.deepEqual(cloud.take(), FIRST);
  });
}

test("a push during a build cancels the build, and its check says so", async (t) => {
  const { cloud, deploy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  await pass();
  await pass();
  cloud.take();
  await deploy("r2", { dev: "v2" });
  assert.deepEqual(cloud.take(), ["cancel build", "push", "build"]);
  // The cancelled report waits for the next poll, so that the router logs the
  // new build first. The router then ignores the old build in its log.
  assert.deepEqual(cloud.takeReports(), ["dev r1 in_progress"]);
  await pass();
  assert.deepEqual(cloud.takeReports().sort(), ["dev r1 cancelled", "dev r2 in_progress"]);
});

test("removing an outpost during a build reports the build as cancelled", async (t) => {
  const { cloud, deploy, destroy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  await pass();
  await destroy();
  assert.deepEqual(cloud.takeReports(), ["dev r1 cancelled"]);
});

test("a report that fails while an outpost is removed is sent again", async (t) => {
  const { cloud, deploy, destroy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  await pass();
  cloud.failNext(/^POST \/builds$/);
  await destroy();
  assert.deepEqual(cloud.takeReports(), []);
  await pass();
  assert.deepEqual(cloud.takeReports(), ["dev r1 cancelled"]);
});

test("containers that are created together share a build token", async (t) => {
  const { cloud, deploy } = await start(t);
  await deploy("r1", { ci: "v1", dev: "v1", docs: "v1" });
  assert.equal(cloud.triggers.size, 3);
  assert.equal(cloud.buildTokens.length, 1);
});

test("removing a repo that never had an outpost doesn't use the state store", async (t) => {
  const { destroy } = await start(t, { url: "https://no-store.test" });
  await destroy();
});

test("a failed build starts again once, and the next deploy pushes the same source again", async (t) => {
  const { cloud, deploy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  await pass();
  cloud.finish("fail");
  await pass();
  assert.deepEqual(cloud.takeReports(), ["dev r1 in_progress"]);
  cloud.take();
  await pass();
  assert.deepEqual(cloud.take(), []);
  await pass(3 * MINUTE);
  assert.deepEqual(cloud.take(), ["build"]);
  cloud.finish("fail");
  await pass();
  assert.deepEqual(cloud.takeReports(), ["dev r1 failure"]);
  await deploy("r1", { dev: "v1" });
  assert.deepEqual(cloud.take(), ["push", "build"]);
});

test("resources that were deleted by hand are created again", async (t) => {
  const { cloud, deploy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  cloud.take();
  cloud.triggers.clear();
  cloud.workers.clear();
  await deploy("r1", { dev: "v1" });
  assert.deepEqual(cloud.take(), ["create worker", "push", "create trigger"]);
  cloud.repos.clear();
  await deploy("r1", { dev: "v1" });
  assert.deepEqual(cloud.take().sort(), ["create repo", "create trigger", "delete trigger", "push"]);
  await pass();
  assert.deepEqual(cloud.take(), ["build"]);
});

test("a Worker deleted by hand during its build isn't reported as cancelled when the same commit builds again", async (t) => {
  const { cloud, deploy, pass } = await start(t);
  await deploy("r1", { dev: "v1" });
  await pass();
  cloud.triggers.clear();
  cloud.workers.clear();
  cloud.takeReports();
  await deploy("r1", { dev: "v1" });
  await pass();
  await pass();
  assert.deepEqual(cloud.takeReports(), ["dev r1 in_progress"]);
});

test("a removed container is deleted after its build stops, and the others stay", async (t) => {
  const { cloud, deploy, pass } = await start(t);
  await deploy("r1", { ci: "v1", dev: "v1" });
  await pass();
  cloud.take();
  await deploy("r2", { ci: "v1" });
  assert.deepEqual(cloud.take(), ["delete trigger", "cancel build", "delete worker", "delete repo"]);
  assert.deepEqual([...cloud.workers.keys()], ["hub-ci"]);
  await pass();
  assert.ok(cloud.takeReports().includes("dev r1 cancelled"));
});

test("an outpost from before Notation kept state is taken over, and its removed containers are deleted", async (t) => {
  const { cloud, kv, deploy } = await start(t);
  // Creates what an older hub would have left, without any Notation state.
  const old = ["hub-dev", "hub-gone"];
  for (const worker of old) {
    await fetch(`${cloud.url}/api.cloudflare.com/client/v4/accounts/acc/artifacts/namespaces/ns/repos`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: worker }),
    });
    cloud.workers.set(worker, `tag-${worker}`);
    cloud.triggers.set(`tag-${worker}`, { id: `trigger-${worker}`, repo: worker, repoId: cloud.repos.get(worker)! });
  }
  await kv.put("outpost-workers/acme/api", JSON.stringify({ dev: "hub-dev", gone: "hub-gone" }));
  cloud.take();
  await deploy("r1", { dev: "v1" });
  assert.deepEqual(cloud.take().sort(), ["build", "delete repo", "delete worker", "push"]);
  assert.deepEqual([...cloud.workers], [["hub-dev", "tag-hub-dev"]]);
  assert.equal(await kv.get("outpost-workers/acme/api"), null);
});

test("a deploy that fails or loses a reply finishes on the next try, without duplicates", async (t) => {
  const { cloud, deploy } = await start(t);
  cloud.failNext(/^PUT .*\/workers\/scripts/, true);
  await assert.rejects(deploy("r1", { dev: "v1" }), /status 500/);
  assert.deepEqual(cloud.take(), ["create repo", "create worker"]);
  cloud.failNext(/^POST \/client.*\/builds\/workers/);
  await assert.rejects(deploy("r1", { dev: "v1" }), /status 500/);
  assert.deepEqual(cloud.take(), ["push"]);
  assert.deepEqual(await deploy("r1", { dev: "v1" }), ["dev"]);
  assert.deepEqual(cloud.take(), ["create trigger"]);
});

test("a deploy whose object restarts finishes on the next try", async (t) => {
  const { cloud, deploy, abort } = await start(t);
  const first = deploy("r1", { dev: "v1" }).catch((error: Error) => error);
  while (!cloud.repos.size) await new Promise((resolve) => setTimeout(resolve, 5));
  await abort().catch(() => {});
  assert.ok((await first) instanceof Error);
  await deploy("r1", { dev: "v1" });
  assert.equal(cloud.repos.size, 1);
  assert.equal(cloud.take().filter((write) => write === "create repo").length, 1);
});
