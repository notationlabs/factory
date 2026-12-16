import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { NodeDurableRuntime } from "@notation/core";
import { isNameSafe } from "@notation/core/config";
import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { sources } from "@notation/std/stateless";
import { rolldown } from "rolldown";
import { BuildJournal, type Stored } from "../workers/build-journal.ts";
import { BuildReports } from "../workers/build-reports.ts";
import type { KVNamespace } from "../workers/types.ts";
import { deploymentScope, reconcile } from "./deployment/deploy.ts";
import { type Deployment, type Journal, outpostWorkerName, type Repair, type Source, sourceHash } from "./deployment/protocol.ts";
import { commitSource, type GitRemote } from "./deployment/source-commit.ts";
import { type Build, triggerFor } from "./deployment/builds.ts";
import { idle } from "./deployment/ownership.ts";

const target = {
  accountId: "acc", prefix: "app--stage--outposts", namespace: "hub-namespace", deployer: "hub-deployer",
  routerWorker: "hub-router", compatibilityDate: "2026-10-12",
};
const repo = "Acme/An_Example.With--A-Long-Name-0123456789";
const secret = "not-a-real-builds-token-do-not-persist";
const source = async (container = "dev", text = "confidential-source-text") => {
  const worker = await outpostWorkerName(target, repo, container);
  const files = {
    ".factory/infra.ts": text,
    "outpost.js": "bundled-worker-content",
    Dockerfile: "FROM private-dockerfile",
    "wrangler.json": "private-wrangler-config",
  };
  return { worker, container, files, executables: [], hash: await sourceHash(files, []) };
};

const fixture = async (t: TestContext, state?: { url: string; token: InstanceType<typeof sources.Env>["credentials"]["value"] }) => {
  const directory = mkdtempSync(join(tmpdir(), "factory-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "state.db");
  const unit = await source();
  const { worker } = unit;
  const app = { id: "app", name: worker.replace(/-{2,}/g, "-"), durable_objects: { namespace_id: "do" } };
  const artifact = {
    id: "repo-id", name: worker, remote: `https://acc.artifacts.cloudflare.net/git/hub-namespace/${worker}.git`,
  };
  const trigger = {
    trigger_uuid: "trigger", external_script_id: "tag", branch_includes: ["main"], build_command: "",
    deploy_command: "npx wrangler deploy", root_directory: "/",
    repo_connection: {
      repo_id: artifact.id, repo_name: worker, provider_type: "cloudflare_artifacts", provider_account_id: target.namespace,
    },
  };
  const bindings = [
    { type: "plain_text", name: "WORKER_NAME", text: worker },
    { type: "plain_text", name: "REPO", text: repo },
    { type: "plain_text", name: "CONTAINER", text: unit.container },
    { type: "service", name: "DEPLOYER", service: target.deployer },
    { type: "service", name: "SERVICES", service: target.routerWorker, entrypoint: "ServiceGateway" },
    { type: "durable_object_namespace", name: "OUTPOSTS", class_name: "OutpostContainer", namespace_id: "do" },
  ];
  const events: string[] = [];
  const reports: { report: BuildReport; signature: string }[] = [];
  const builds: Build[] = [];
  const live = {
    repo: false, worker: false, built: false, trigger: false, app: false, tag: "tag", bindings, artifact, appRecord: app, triggerRecord: trigger,
    head: null as string | null, interrupt: "", builds, split: false, conflict: false, reserved: false,
  };
  const existing = () => Object.assign(live, { repo: true, worker: true, built: true, trigger: true, app: true, head: "legacy" });
  const values = new Map<string, unknown>();
  let alarm: number | null = null;
  const journal = new BuildJournal({
    get: async (key) => values.get(key),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => values.delete(key),
    list: async (options) => new Map([...values].filter(([k]) => k.startsWith(options?.prefix ?? ""))),
    setAlarm: async (time) => void (alarm = time),
    getAlarm: async () => alarm,
  }, { delete: async () => {} } as unknown as KVNamespace);
  const interrupt = (where: string) => {
    if (live.interrupt === where) {
      live.interrupt = "";
      throw new Error(`Interrupted ${where}`);
    }
  };
  const remote: GitRemote = {
    head: async () => live.head,
    prepare: async (source, nonce, timestamp) => {
      const { commit } = await commitSource(source.files, source.executables, nonce, timestamp);
      return { commit, push: async () => {
        interrupt("before push");
        events.push("push");
        live.head = commit;
        interrupt("after push");
      } };
    },
  };
  const ok = (result: unknown) => Response.json({ success: true, result });
  const absent = () => Response.json({ success: false }, { status: 404 });
  const router = "https://router.example";
  const poller = new BuildReports(journal, { ...target, router, sleepAfter: "10m", maxInstances: 5 }, secret, "test-root-key");
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    if (url === `${router}/builds`) {
      reports.push(JSON.parse(String(init.body)));
      return ok({});
    }
    const path = new URL(url).pathname.replace("/client/v4/accounts/acc", "");
    const method = init.method ?? "GET";
    if (method !== "GET") events.push(`${method} ${path}`);
    if (path === "/client/v4/user/tokens/verify") return ok({ id: "user-token" });
    if (path === "/builds/tokens") return ok([{ cloudflare_token_id: "user-token", build_token_uuid: "token-uuid" }]);
    if (path === "/containers/applications") return ok(live.app ? [app] : []);
    if (path === "/containers/applications/app" && method === "DELETE") {
      live.app = false;
      return ok({});
    }
    if (path === `/workers/services/${worker}`) {
      return live.worker ? ok({ default_environment: { script: { tag: live.tag } } }) : absent();
    }
    if (path === "/workers/workers" && method === "POST") {
      if (live.conflict || live.reserved) return Response.json({ success: false }, { status: 409 });
      live.reserved = true;
      interrupt("after reservation");
      return ok({ name: worker, id: live.tag });
    }
    if (path === `/workers/workers/${worker}`) {
      return live.reserved || live.worker ? ok({ name: worker, id: live.tag }) : absent();
    }
    if (path === "/workers/workers/tag/versions") return ok(live.worker ? [{ id: "serving" }] : []);
    if (path === "/workers/workers/tag" && method === "DELETE") {
      live.worker = live.reserved = false;
      return ok({});
    }
    if (path === `/workers/scripts/${worker}/deployments`) {
      return ok({ deployments: [{ versions: [{ version_id: "serving", percentage: live.split ? 50 : 100 }] }] });
    }
    if (path === `/workers/scripts/${worker}/versions/serving`) return ok({ resources: live.built ? { bindings } : {} });
    if (path === `/workers/scripts/${worker}`) {
      if (method === "GET") return new Response('export default { fetch: () => new Response("building", { status: 503 }) };');
      if (method === "PUT") {
        interrupt("before placeholder");
        assert.ok(live.reserved);
        assert.equal(live.worker, false, "a live Worker must never be overwritten");
        assert.equal(await ((init.body as FormData).get("placeholder.js") as Blob).text(),
          'export default { fetch: () => new Response("building", { status: 503 }) };');
        live.worker = true;
        interrupt("after placeholder");
      }
      return ok({ tag: live.tag });
    }
    if (path === "/artifacts/namespaces/hub-namespace/repos" && method === "POST") {
      live.repo = true;
      interrupt("after repo");
      return ok(artifact);
    }
    if (path === `/artifacts/namespaces/hub-namespace/repos/${worker}`) {
      if (method === "DELETE") live.repo = false;
      return live.repo ? ok(artifact) : absent();
    }
    if (path === "/builds/workers" && method === "POST") {
      live.trigger = true;
      interrupt("after trigger");
      return ok({});
    }
    if (path === "/builds/workers/tag/triggers") return ok(live.trigger ? [trigger] : []);
    if (path === "/builds/workers/tag/builds") return ok(builds);
    if (path === "/builds/triggers/trigger/builds" && method === "POST") {
      interrupt("before start");
      if (live.interrupt === "reject") {
        live.interrupt = "";
        return Response.json({ success: false }, { status: 403 });
      }
      const build: Build = {
        build_uuid: `build-${builds.length}`, created_on: new Date().toISOString(),
        status: "stopped", build_outcome: "success",
      };
      builds.push(build);
      interrupt("after start");
      return ok(build);
    }
    if (path === "/builds/triggers/trigger" && method === "DELETE") {
      live.trigger = false;
      interrupt("after trigger delete");
      return ok({});
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  const run = async (job: Deployment) => {
    const deployment = await deploymentScope(target, job.repo);
    const runtime = state ? await NodeDurableRuntime.open({ deployment: { ...deployment, state } }) :
      new NodeDurableRuntime({ databasePath, deployment });
    const call: Journal = async (op) => {
      if (op.op === "accept") interrupt("before watch");
      const result = await journal.handle(op);
      if (op.op === "accept") interrupt("after watch");
      return result;
    };
    try {
      const started = await reconcile(job, { token: secret, journal: call, remote: () => remote }, runtime);
      return { started, state: await runtime.state.values() };
    } finally {
      runtime.close();
    }
  };
  const deploy = (sources: Source[] = [unit]) => run({ action: "deploy", repo, target, sources, ref: "ref" });
  const destroy = () => run({ action: "destroy", repo: repo.toLowerCase(), target });
  const adopt = async (hash = unit.hash) => {
    const result = await run({ action: "adopt", repo, target, inventory: [{ worker, container: unit.container, hash }] });
    await journal.adopt(worker, hash);
    return result;
  };
  const repair = (kind: Repair["kind"], commit = live.head!, repoId = artifact.id) => {
    const unit = { repo, repoId, worker, container: "dev" };
    const linked = { ...unit, tag: live.tag, trigger: trigger.trigger_uuid };
    const repair: Repair = kind === "repo" ? { kind, ...unit } : kind === "worker" ? { kind, ...unit, tag: live.tag } :
      kind === "application" ? { kind, ...linked, appId: app.id, namespaceId: "do" } :
      kind === "retry-started" || kind === "started" ?
        { kind, ...linked, commit, build: kind === "started" ? "build-0" : "build-1" } : { kind, ...linked, commit };
    return run({ action: "repair", repo, target, repair });
  };
  return { events, live, existing, adopt, deploy, destroy, run, repair, journal, values, unit, databasePath, alarm: () => alarm, reports, poller };
};

test("fresh Node runtimes share an authenticated outpost deployment on local workerd", { timeout: 30_000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "factory-state-"));
  const ca = getCACertificates();
  t.after(() => {
    setDefaultCACertificates(ca);
    rmSync(directory, { recursive: true, force: true });
  });
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", "cert.pem"], { cwd: directory, stdio: "ignore" });
  const httpsCert = readFileSync(join(directory, "cert.pem"), "utf8");
  setDefaultCACertificates([...ca, httpsCert]);
  const bundle = await rolldown({
    input: join(import.meta.dirname, "../workers/outpost-state.ts"), platform: "neutral", tsconfig: false,
    external: [/^cloudflare:/, /^node:/], resolve: { conditionNames: ["workerd", "worker", "import", "default"] },
  });
  const { output } = await bundle.generate({ format: "esm", codeSplitting: false });
  await bundle.close();
  const { Miniflare, convertV4MiniflareOptions } = createRequire(import.meta.resolve("wrangler"))("miniflare");
  const token = crypto.randomUUID();
  const store = new Miniflare(convertV4MiniflareOptions({
    name: "state", host: "127.0.0.1", port: 0, cf: false, https: true, httpsCert,
    httpsKey: readFileSync(join(directory, "key.pem"), "utf8"), modulesRoot: directory,
    modules: [
      { type: "ESModule", path: join(directory, "entry.mjs"), contents: `import state, {OutpostState} from './state.mjs';
        export {OutpostState}; export default {fetch(request, env) {
          return state.fetch(request, {STATE_DO:env.STATE_DO, STATE_TOKEN:{get:async()=>env.TEST_TOKEN}});
        }}` },
      { type: "ESModule", path: join(directory, "state.mjs"), contents: output[0].code },
    ],
    compatibilityDate: target.compatibilityDate, compatibilityFlags: ["nodejs_compat"], bindings: { TEST_TOKEN: token },
    durableObjects: { STATE_DO: { className: "OutpostState", useSQLite: true } },
  }));
  t.after(() => store.dispose());
  const url = (await store.ready).origin;
  assert.equal((await fetch(url, { headers: { Authorization: "Bearer wrong" } })).status, 401);
  const key = `FACTORY_TEST_${crypto.randomUUID().replaceAll("-", "")}`;
  process.env[key] = token;
  t.after(() => { delete process.env[key]; });
  const f = await fixture(t, { url, token: new sources.Env("state-token", { config: { key } }).credentials.value });
  f.existing();
  assert.equal((await f.adopt()).state.length, 3);
  assert.deepEqual((await f.deploy()).started, []);
  assert.deepEqual(f.events, []);
  assert.deepEqual((await f.destroy()).state, []);
  assert.equal(f.live.repo, false);
});

test("the deployment scope is name-safe, case-insensitive and isolated by hub and repo", async () => {
  const scope = await deploymentScope(target, repo);
  assert.ok(isNameSafe(scope.app) && isNameSafe(scope.stage));
  assert.deepEqual(await deploymentScope(target, repo.toLowerCase()), scope);
  assert.notDeepEqual(await deploymentScope(target, repo + "-fork"), scope);
  assert.notDeepEqual(await deploymentScope({ ...target, prefix: "other" }, repo), scope);
});

test("adoption and an unchanged deploy never publish, including after a repeated import", async (t) => {
  const f = await fixture(t);
  f.existing();
  assert.equal((await f.adopt()).state.length, 3);
  await f.adopt();
  assert.deepEqual((await f.deploy()).started, []);
  assert.deepEqual(f.events, []);
});

test("a new outpost only uploads a placeholder, starts once and persists no source or tokens", async (t) => {
  const f = await fixture(t);
  const { started, state } = await f.deploy();
  assert.equal(started[0]?.build, "build-0");
  assert.ok(f.alarm());
  assert.equal(f.events.filter((e) => e === "push").length, 1);
  const recorded = readFileSync(f.databasePath);
  for (const value of [secret, ...Object.values(f.unit.files)]) {
    assert.equal(recorded.includes(value), false);
    assert.equal(JSON.stringify(state).includes(value), false);
  }
  const count = f.events.length;
  await f.deploy();
  assert.equal(f.events.length, count);
});

test("first-sync removal imports without source and deletes only the verified graph in order", async (t) => {
  const f = await fixture(t);
  f.existing();
  await f.adopt("");
  assert.deepEqual(f.events, []);
  assert.deepEqual((await f.destroy()).state, []);
  assert.deepEqual(f.events, [
    "DELETE /builds/triggers/trigger", "DELETE /containers/applications/app",
    "DELETE /workers/workers/tag", `DELETE /artifacts/namespaces/hub-namespace/repos/${f.unit.worker}`,
  ]);
});

for (const where of ["before placeholder", "after placeholder", "before push", "after push", "after trigger", "reject", "after start", "before watch", "after watch"]) {
  test(`the next deployment recovers an interruption ${where} without a second publication`, async (t) => {
    const f = await fixture(t);
    f.live.interrupt = where;
    await assert.rejects(f.deploy());
    const before = await f.journal.read(f.unit.worker);
    if (where !== "after watch") assert.equal(before?.hash, "");
    if (where === "after trigger") {
      await assert.rejects(f.deploy(), /Untracked/);
      await f.repair("trigger");
    }
    const { started } = await f.deploy();
    assert.equal(started.length, 1);
    assert.equal(started[0]!.commit, f.live.head);
    assert.equal(started[0]!.build, "build-0");
    assert.equal(f.live.builds.length, 1);
    assert.equal(f.events.filter((event) => event === "push").length, 1);
    assert.equal((await f.journal.read(f.unit.worker))?.hash, f.unit.hash);
    assert.ok(f.values.has(`${f.unit.worker}/${f.live.head}`));
  });
}

test("a name claimed between lookup and create prevents any Worker upload", async (t) => {
  const f = await fixture(t);
  f.live.conflict = true;
  await assert.rejects(f.deploy());
  assert.ok(f.events.includes("POST /workers/workers"));
  assert.ok(!f.events.some((event) => event.startsWith("PUT") || event === "push"));
});

for (const replacement of ["id", "script", "trigger"]) {
  test(`a changed ${replacement} while recording the reservation blocks the placeholder upload`, async (t) => {
    const f = await fixture(t);
    const handle = f.journal.handle.bind(f.journal);
    t.mock.method(f.journal, "handle", async (op: Parameters<Journal>[0]) => {
      const saved = await handle(op);
      if (op.op === "pin" && op.creating === "worker" && op.pins.tag) {
        if (replacement === "id") f.live.tag = "other";
        if (replacement === "script") f.live.worker = true;
        if (replacement === "trigger") f.live.trigger = true;
      }
      return saved;
    });
    await assert.rejects(f.deploy(), /Cannot verify ownership/);
    assert.ok(!f.events.some((event) => event.startsWith("PUT") || event === "push"));
  });
}

for (const action of ["deploy", "remove"]) {
  test(`a lost reservation response needs confirmation of an empty Worker before ${action}`, async (t) => {
    const f = await fixture(t);
    f.live.interrupt = "after reservation";
    await assert.rejects(f.deploy());
    const resume = () => action === "deploy" ? f.deploy() : f.destroy();
    await assert.rejects(resume(), /reserved Worker ID/);
    await assert.rejects(f.repair("worker", "", "wrong"));
    f.live.head = "other";
    await assert.rejects(f.repair("worker"), /empty Worker/);
    f.live.head = null;
    f.live.worker = true;
    await assert.rejects(f.repair("worker"), /empty Worker/);
    f.live.worker = false;
    await f.repair("worker");
    await assert.rejects(f.repair("worker"));
    f.live.tag = "replacement";
    await assert.rejects(resume(), /reserved Worker ID/);
    assert.ok(f.events.every((event) => event.startsWith("POST")));
    f.live.tag = "tag";
    await resume();
    assert.equal(f.events.filter((event) => event === "POST /workers/workers").length, 1);
    assert.equal(f.events.filter((event) => event.startsWith("PUT")).length, action === "deploy" ? 1 : 0);
    assert.equal(f.live.reserved, action === "deploy");
  });
}

test("an empty replacement store cannot acknowledge removal of a tracked live outpost", async (t) => {
  const f = await fixture(t);
  f.existing();
  const { worker, container } = f.unit;
  await assert.rejects(f.run({ action: "destroy", repo, target, tracked: [{ worker, container }] }), /Missing deployment state/);
  assert.deepEqual(f.events, []);
});

for (const mismatch of ["repo", "remote", "tag", "trigger", "router", "namespace", "application", "active build", "traffic split"]) {
  test(`${mismatch} mismatch stops deletion before the first write`, async (t) => {
    const f = await fixture(t);
    f.existing();
    await f.adopt();
    const { live } = f;
    if (mismatch === "repo") live.artifact.id = "other";
    if (mismatch === "remote") live.artifact.remote = "https://somewhere-else.example/";
    if (mismatch === "tag") live.tag = "other";
    if (mismatch === "trigger") live.triggerRecord.trigger_uuid = "other";
    if (mismatch === "router") live.bindings.find((b) => b.name === "SERVICES")!.service = "other";
    if (mismatch === "namespace") live.appRecord.durable_objects.namespace_id = "other";
    if (mismatch === "application") live.appRecord.id = "other";
    if (mismatch === "traffic split") live.split = true;
    if (mismatch === "active build") live.builds.push({
      build_uuid: "in-flight", status: "running", build_outcome: null, created_on: new Date().toISOString(),
    });
    await assert.rejects(f.destroy());
    assert.deepEqual(f.events, []);
  });
}

for (const parent of ["artifact", "outpost"]) {
  test(`a missing ${parent} record stops removal even when the Build still has its ID`, async (t) => {
    const f = await fixture(t);
    f.existing();
    await f.adopt();
    const runtime = new NodeDurableRuntime({ databasePath: f.databasePath, deployment: await deploymentScope(target, repo) });
    t.after(() => runtime.close());
    const records = await runtime.state.values();
    t.mock.method(runtime.state, "values", async () => records.filter(({ id }) => !id.startsWith(`${parent}:`)));
    await assert.rejects(reconcile({ action: "destroy", target, repo }, {
      token: secret, journal: (op) => f.journal.handle(op),
    }, runtime), /Incomplete outpost graph/);
    assert.deepEqual(f.events, []);
    assert.equal((await f.journal.read(f.unit.worker))?.pins?.repoId, "repo-id");
  });
}

for (const changed of ["application", "missing app", "namespace", "trigger", "head"]) {
  test(`a changed ${changed} after reserving a push stops publication until the original target is restored`, async (t) => {
    const f = await fixture(t);
    f.existing();
    await f.adopt();
    const { live } = f;
    const binding = live.bindings.find(({ name }) => name === "OUTPOSTS")!;
    const handle = f.journal.handle.bind(f.journal);
    t.mock.method(f.journal, "handle", async (op: Parameters<Journal>[0]) => {
      const saved = await handle(op);
      if (op.op === "reserve") {
        if (changed === "application") live.appRecord.id = "replacement";
        if (changed === "missing app") live.app = false;
        if (changed === "namespace") binding.namespace_id = live.appRecord.durable_objects.namespace_id = "other";
        if (changed === "trigger") live.triggerRecord.trigger_uuid = "replacement";
        if (changed === "head") live.head = "external";
      }
      return saved;
    });
    const next = await source("dev", "fix");
    await assert.rejects(f.deploy([next]), /ambiguous|missing|changed|differs/);
    assert.deepEqual(f.events, []);
    const intent = (await f.journal.read(f.unit.worker))?.pending;
    assert.ok(intent);
    live.appRecord.id = "app";
    live.app = true;
    binding.namespace_id = live.appRecord.durable_objects.namespace_id = "do";
    live.triggerRecord.trigger_uuid = "trigger";
    live.head = "legacy";
    assert.equal((await f.deploy([next])).started[0]?.commit, intent.commit);
    assert.deepEqual(f.events, ["push"]);
  });
}

test("cleanup checks all build pages and rejects a missing or partial trigger list", async (t) => {
  const pages: number[] = [];
  let triggers: unknown = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/triggers")) {
      return Response.json({ success: true, result: triggers, result_info: { total_count: 1 } });
    }
    const page = Number(searchParams.get("page"));
    pages.push(page);
    return Response.json({
      success: true, result_info: { page, total_pages: 2 },
      result: [{ build_uuid: String(page), status: page === 1 ? "stopped" : "running" }],
    });
  });
  await assert.rejects(idle(secret, target, "worker", "tag"), /still publish/);
  assert.deepEqual(pages, [1, 2]);
  await assert.rejects(triggerFor(secret, target, "worker", "tag", "repo"), /Incomplete/);
  triggers = {};
  await assert.rejects(triggerFor(secret, target, "worker", "tag", "repo"), /Invalid/);
});

test("a placeholder with a pending legacy watch is adopted without pushing or resetting its retry", async (t) => {
  const f = await fixture(t);
  f.existing();
  f.live.built = f.live.app = false;
  const pending = { ...f.unit, repo, ref: "old", tag: "tag", commit: "legacy", since: 1234, retried: true };
  const key = `${f.unit.worker}/legacy`;
  f.values.set(key, pending);
  await f.adopt();
  assert.deepEqual(f.values.get(key), pending);
  assert.deepEqual(f.events, []);
  f.live.built = f.live.app = true;
  await assert.rejects(f.deploy([]), /record its application/);
  assert.deepEqual(f.events, []);
  await f.deploy();
  await assert.rejects(f.deploy([]), /Waiting for the build/);
  f.live.builds.push({
    build_uuid: "previous", build_trigger_metadata: { commit_hash: "legacy" },
    status: "stopped", build_outcome: "success", created_on: new Date().toISOString(),
  });
  await f.deploy([]);
  assert.equal(f.events[1], "DELETE /containers/applications/app");
  assert.equal(f.values.size, 0);
});

test("a changed desired hash only publishes in the deploy pass, and automatic builds recover a lost push response", async (t) => {
  const f = await fixture(t);
  f.existing();
  await f.adopt("1".repeat(64));
  assert.deepEqual(f.events, []);
  f.live.interrupt = "after push";
  await assert.rejects(f.deploy());
  const { started } = await f.deploy();
  assert.equal(started[0]?.commit, f.live.head);
  assert.equal(started[0]?.build, undefined);
  assert.deepEqual(f.events, ["push"]);
});

test("a terminal failure permits a new commit of the same source and stale failures cannot clear it", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  await f.journal.failed(first);
  const second = (await f.deploy()).started[0]!;
  assert.equal(second.hash, first.hash);
  assert.notEqual(second.commit, first.commit);
  await f.journal.failed(first);
  assert.equal(await f.journal.current(second), true);
  assert.equal(await f.journal.current(first), false);
  assert.equal(f.live.builds.length, 1);
  assert.equal(f.events.filter((event) => event === "push").length, 2);
});

test("a destroy resumes after losing the response to a trigger delete", async (t) => {
  const f = await fixture(t);
  f.existing();
  await f.adopt();
  f.live.interrupt = "after trigger delete";
  await assert.rejects(f.destroy());
  assert.equal(f.live.worker, true);
  assert.deepEqual((await f.destroy()).state, []);
  assert.equal(f.live.repo, false);
});

test("BuildWatch signs reports and recovers a lost response to the one delayed retry by UUID", async (t) => {
  const f = await fixture(t);
  const build = (await f.deploy()).started[0]!;
  const key = `${build.worker}/${build.commit}`;
  f.live.builds[0]!.build_outcome = "terminated";
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  await f.poller.alarm();
  assert.equal((f.values.get(key) as Stored).retryAt, now + 120_000);
  now += 119_999;
  await f.poller.alarm();
  assert.equal(f.live.builds.length, 1);
  now++;
  f.live.interrupt = "after start";
  await f.poller.alarm();
  assert.equal(f.live.builds.length, 2);
  f.live.builds[1]!.created_on = new Date(now).toISOString();
  await f.poller.alarm();
  const retry = f.values.get(key) as Stored;
  assert.equal(retry.build, "build-1");
  assert.equal(retry.retried, true);
  f.live.builds[1]!.build_outcome = "fail";
  await f.poller.alarm();
  assert.equal(f.values.has(key), false);
  assert.equal(await f.journal.current(build), false);
  assert.equal(f.live.builds.length, 2);
  assert.deepEqual(f.reports.map(({ report }) => report.state), ["in_progress", "in_progress", "failure"]);
  for (const { report, signature } of f.reports) {
    assert.equal(report.ref, "ref");
    assert.equal(report.repo, repo);
    assert.equal(signature, await signBuildReport("test-root-key", report));
  }
});

test("a newer push during the retry delay prevents a retry and keeps its hash", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  f.live.builds[0]!.build_outcome = "fail";
  await f.poller.alarm();
  const second = (await f.deploy([await source("dev", "changed")])).started[0]!;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 120_000);
  await f.poller.alarm();
  assert.equal(f.live.builds.length, 1);
  assert.equal(await f.journal.current(first), false);
  assert.equal(await f.journal.current(second), true);
  assert.equal(f.reports.at(-1)!.report.state, "failure");
  f.live.builds.push({
    build_uuid: "auto", status: "stopped", build_outcome: "success", created_on: new Date().toISOString(),
    build_trigger_metadata: { commit_hash: second.commit },
  });
  await f.poller.alarm();
  assert.equal(f.reports.at(-1)!.report.state, "success");
});

test("ambiguous manual start results do not cause a duplicate start or a false acknowledgement", async (t) => {
  const f = await fixture(t);
  f.live.interrupt = "after start";
  await assert.rejects(f.deploy());
  f.live.builds.push({ ...f.live.builds[0]!, build_uuid: "unrelated" });
  await assert.rejects(f.deploy());
  assert.equal(f.events.filter((e) => e === "POST /builds/triggers/trigger/builds").length, 1);
  assert.equal((await f.journal.read(f.unit.worker))?.hash, "");
  await assert.rejects(f.repair("not-started"), /Cannot rule out/);
  await f.repair("started");
  assert.equal((await f.deploy()).started[0]?.build, "build-0");
});

for (const where of ["after start", "before watch", "after watch"]) {
  test(`a replacement trigger ${where} cannot be imported or deleted`, async (t) => {
    const f = await fixture(t);
    f.live.interrupt = where;
    await assert.rejects(f.deploy());
    f.live.triggerRecord.trigger_uuid = "replacement";
    const count = f.events.length;
    await assert.rejects(f.deploy(), /trigger ID differs/);
    await assert.rejects(f.destroy(), /trigger ID differs/);
    assert.equal(f.events.length, count);
  });
}

for (const adopted of [true, false]) {
  test(`a ${adopted ? "legacy" : "new"} placeholder retains its first application ID across source changes`, async (t) => {
    const f = await fixture(t);
    if (adopted) {
      f.existing();
      f.live.app = f.live.built = false;
      await f.adopt();
    } else await f.deploy();
    f.live.app = f.live.built = true;
    await f.deploy();
    await f.deploy([await source("dev", "changed")]);
    f.live.appRecord.id = "replacement";
    await assert.rejects(f.destroy(), /ambiguous/);
    f.live.app = false;
    await assert.rejects(f.deploy(), /missing/);
    assert.ok(!f.events.some((event) => event.startsWith("DELETE")));
  });
}

test("a failed first image can be corrected or removed without an application", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  f.live.built = true;
  await f.journal.failed(first);
  const next = (await f.deploy([await source("dev", "fix")])).started[0]!;
  assert.notEqual(next.commit, first.commit);
  assert.equal((await f.journal.read(first.worker))?.pins?.namespaceId, "do");
  await assert.rejects(f.destroy(), /Waiting for the build/);
  f.live.builds.push({
    ...f.live.builds[0]!, build_uuid: "corrected", build_trigger_metadata: { commit_hash: next.commit },
  });
  assert.deepEqual((await f.destroy()).state, []);
});

test("a build accepted before it appears in history blocks removal until the exact build stops", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  const accepted = f.live.builds.pop()!;
  await assert.rejects(f.destroy(), /Waiting for the build/);
  f.live.builds.push({ ...accepted, build_uuid: "different", build_trigger_metadata: { commit_hash: first.commit } });
  await assert.rejects(f.destroy(), /Waiting for the build/);
  f.live.builds.push({ ...accepted, trigger: { trigger_uuid: "other" } });
  await assert.rejects(f.destroy(), /Waiting for the build/);
  assert.ok(!f.events.some((event) => event.startsWith("DELETE")));
  f.live.builds[1] = accepted;
  assert.deepEqual((await f.destroy()).state, []);
});

test("a partial legacy build survives re-import after its source hash disappears", async (t) => {
  const f = await fixture(t);
  f.existing();
  f.live.app = false;
  await f.adopt();
  await f.adopt("");
  assert.deepEqual(f.events, []);
  assert.deepEqual((await f.destroy()).state, []);
});

test("a late legacy inventory cannot roll back a published source or force an adoption update", async (t) => {
  const f = await fixture(t);
  const { started: [build] } = await f.deploy();
  const before = f.events.length;
  await f.adopt("a".repeat(64));
  assert.equal((await f.journal.read(f.unit.worker))?.hash, f.unit.hash);
  assert.deepEqual((await f.deploy()).started, [build]);
  assert.equal(f.events.length, before);
});

test("an interrupted empty repo needs explicit confirmation of its exact ID", async (t) => {
  const f = await fixture(t);
  f.live.interrupt = "after repo";
  await assert.rejects(f.deploy());
  await assert.rejects(f.deploy(), /Untracked/);
  await assert.rejects(f.repair("repo", "", "different"), /repo ID/);
  await f.repair("repo");
  await assert.rejects(f.repair("repo"));
  assert.equal((await f.deploy()).started.length, 1);
  assert.equal(f.events.filter((event) => event.endsWith("/repos")).length, 1);
});

for (const interruption of ["superseded", "removal", "failure"]) {
  test(`cancelling an unpushed intent keeps the actual Git head after ${interruption}`, async (t) => {
    const f = await fixture(t);
    const first = (await f.deploy()).started[0]!;
    f.live.interrupt = "before push";
    await assert.rejects(f.deploy([await source("dev", "changed")]), /before push/);
    if (interruption === "removal") {
      const handle = f.journal.handle.bind(f.journal);
      t.mock.method(f.journal, "handle", async (op: Parameters<Journal>[0]) => {
        const saved = await handle(op);
        if (op.op === "cancel") throw new Error("Interrupted after cancel");
        return saved;
      });
      await assert.rejects(f.destroy(), /Interrupted after cancel/);
      assert.equal((await f.journal.read(first.worker))?.commit, f.live.head);
    } else if (interruption === "failure") {
      f.live.builds[0]!.build_outcome = "fail";
      await f.poller.alarm();
      assert.equal((await f.journal.read(first.worker))?.hash, "");
    }
    const { started } = await f.deploy();
    assert.equal(started[0]?.commit, f.live.head);
    if (interruption === "failure") assert.notEqual(f.live.head, first.commit);
    else assert.deepEqual(started, [first]);
    assert.equal((await f.journal.read(first.worker))?.pending, undefined);
    assert.equal(f.events.filter((event) => event === "push").length, interruption === "failure" ? 2 : 1);
  });
}

test("a superseded push never starts a manual build or watch for the old commit", async (t) => {
  const f = await fixture(t);
  f.live.interrupt = "after push";
  await assert.rejects(f.deploy());
  const old = f.live.head;
  const next = (await f.deploy([await source("dev", "fix")])).started[0]!;
  assert.notEqual(next.commit, old);
  assert.equal(f.values.has(`${next.worker}/${old}`), false);
  assert.equal(f.live.builds.length, 1);
});

test("only a verified, unstarted commit can be released for another deployment", async (t) => {
  const f = await fixture(t);
  f.live.interrupt = "before start";
  await assert.rejects(f.deploy());
  await assert.rejects(f.deploy(), /unique/);
  await assert.rejects(f.destroy(), /unique/);
  await assert.rejects(f.repair("not-started", "other"));
  await f.repair("not-started");
  await assert.rejects(f.repair("not-started"));
  const old = f.live.head;
  assert.notEqual((await f.deploy()).started[0]!.commit, old);
});

test("a delayed start with no response blocks both cleanup and a new push", async (t) => {
  const f = await fixture(t);
  const build = (await f.deploy()).started[0]!;
  f.live.builds[0]!.build_outcome = "fail";
  await f.poller.alarm();
  let now = Date.now() + 120_001;
  t.mock.method(Date, "now", () => now);
  f.live.interrupt = "before start";
  await f.poller.alarm();
  await assert.rejects(f.destroy(), /retry/);
  await assert.rejects(f.deploy([await source("dev", "fix")]), /retry/);
  assert.equal(f.live.head, build.commit);
  assert.ok(!f.events.some((event) => event.startsWith("DELETE")));
  await assert.rejects(f.repair("retry-not-started"));
  now += 300_001;
  await f.repair("retry-not-started");
  await f.poller.alarm();
  assert.equal(f.reports.at(-1)?.report.state, "failure");
  assert.deepEqual((await f.destroy()).state, []);
});

test("an operator can resolve a lost retry response to a verified build without starting another", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  const key = `${first.worker}/${first.commit}`;
  f.live.builds[0]!.build_outcome = "fail";
  await f.poller.alarm();
  const now = Date.now() + 120_001;
  t.mock.method(Date, "now", () => now);
  f.live.interrupt = "after start";
  await f.poller.alarm();
  const retry = f.live.builds[1]!;
  retry.created_on = new Date(now).toISOString();
  f.live.builds.push({ ...retry, build_uuid: "another" });
  await f.poller.alarm();
  assert.ok((f.values.get(key) as Stored).starting);
  retry.build_trigger_metadata = { commit_hash: "other" };
  await assert.rejects(f.repair("retry-started"));
  retry.build_trigger_metadata = { commit_hash: first.commit };
  await f.repair("retry-started");
  await assert.rejects(f.repair("retry-started"));
  assert.equal((f.values.get(key) as Stored).build, "build-1");
  await f.poller.alarm();
  assert.equal(f.reports.at(-1)?.report.state, "success");
  assert.equal(f.values.has(key), false);
  assert.equal(f.events.filter((event) => event.endsWith("/trigger/builds")).length, 2);
});

test("a rejected retry reports the original failure and unlocks a corrected deployment", async (t) => {
  const f = await fixture(t);
  const first = (await f.deploy()).started[0]!;
  f.live.builds[0]!.build_outcome = "terminated";
  await f.poller.alarm();
  const now = Date.now() + 120_001;
  t.mock.method(Date, "now", () => now);
  f.live.interrupt = "reject";
  await f.poller.alarm();
  await f.poller.alarm();
  assert.equal(f.reports.at(-1)?.report.state, "failure");
  assert.equal(f.events.filter((event) => event.endsWith("/trigger/builds")).length, 2);
  assert.notEqual((await f.deploy()).started[0]?.commit, first.commit);
});

test("a retry refuses a replacement application before starting any build", async (t) => {
  const f = await fixture(t);
  await f.deploy();
  f.live.app = f.live.built = true;
  f.live.builds[0]!.build_outcome = "fail";
  await f.poller.alarm();
  assert.equal((await f.journal.read(f.unit.worker))?.pins?.appId, "app");
  const now = Date.now() + 120_001;
  t.mock.method(Date, "now", () => now);
  f.live.appRecord.id = "other";
  await f.poller.alarm();
  assert.equal(f.events.filter((event) => event.endsWith("/trigger/builds")).length, 1);
  assert.equal(f.live.builds.length, 1);
});

test("an unacknowledged build keeps its original ref when unchanged source arrives on a new commit", async (t) => {
  const f = await fixture(t);
  const [first] = (await f.deploy()).started;
  const again = () => f.run({ action: "deploy", repo, target, sources: [f.unit], ref: "later" });
  assert.deepEqual((await again()).started, [first]);
  await f.journal.handle({ op: "reported", worker: first!.worker, commit: first!.commit });
  assert.deepEqual((await again()).started, []);
  assert.equal(f.events.filter((event) => event === "push").length, 1);
});

test("success before the deployment reply prevents a stale queued acknowledgement", async (t) => {
  const f = await fixture(t);
  await f.deploy();
  f.live.built = f.live.app = true;
  await f.poller.alarm();
  assert.equal(f.reports.at(-1)?.report.state, "success");
  assert.equal((await f.journal.read(f.unit.worker))?.pins?.appId, "app");
  assert.deepEqual((await f.deploy()).started, []);
});

test("an operator can verify a first application when removal precedes the build report", async (t) => {
  const f = await fixture(t);
  await f.deploy();
  f.live.built = f.live.app = true;
  await assert.rejects(f.destroy(), /record its application/);
  await f.repair("application");
  await assert.rejects(f.repair("application"));
  assert.deepEqual((await f.destroy()).state, []);
});

for (const completed of [false, true]) {
  test(`a partial first deployment keeps its ${completed ? "completed" : "unacknowledged"} build across recovery`, async (t) => {
    const f = await fixture(t);
    const second = await source("other");
    const request = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url.endsWith(second.worker)) return Response.json({ success: false }, { status: 404 });
      if (init.method === "POST" && url.endsWith("/repos") && JSON.parse(String(init.body)).name === second.worker) {
        throw new Error("Second repo unavailable");
      }
      return request(url, init);
    });
    await assert.rejects(f.deploy([f.unit, second]), /Second repo unavailable/);
    const first = (await f.journal.read(f.unit.worker))?.queued;
    assert.ok(first);
    if (completed) {
      await f.poller.alarm();
      assert.equal(f.reports.at(-1)?.report.state, "success");
    }
    const tracked = [f.unit, second].map(({ worker, container }) => ({ worker, container }));
    const recovered = await f.run({ action: "deploy", target, repo, ref: "next", sources: [f.unit], tracked });
    assert.deepEqual(recovered.started, completed ? [] : [first]);
    assert.equal(f.live.builds.length, 1);
    assert.equal(f.events.filter((event) => event === "push").length, 1);
    assert.equal(await f.journal.read(second.worker), undefined);
  });
}

for (const point of ["after repo", "after placeholder", "after push", "reject", "after start", "after watch"]) {
  test(`removal resumes directly ${point} without publishing`, async (t) => {
    const f = await fixture(t);
    f.live.interrupt = point;
    await assert.rejects(f.deploy());
    const { worker, container } = f.unit;
    const remove = () => f.run({ action: "destroy", repo, target, tracked: [{ worker, container }] });
    if (point === "after repo") {
      await assert.rejects(remove(), /Untracked/);
      await f.repair("repo");
    }
    const count = f.events.length;
    assert.deepEqual((await remove()).state, []);
    assert.ok(f.events.slice(count).every((event) => event.startsWith("DELETE")));
    assert.equal(f.live.worker || f.live.repo || f.live.trigger, false);
    assert.equal(f.values.size, 0);
  });
}
