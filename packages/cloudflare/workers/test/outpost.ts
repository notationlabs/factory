import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { NodeDurableRuntime } from "@notation/core";
import type { BuildReport } from "@notation/factory/router";
import type { sources } from "@notation/std/stateless";
import type { Build } from "../../lib/deployment/builds.ts";
import { deploymentScope, reconcile } from "../../lib/deployment/deploy.ts";
import { type Deployment, type Journal, type JournalOperation, outpostWorkerName, type Source, sourceHash } from "../../lib/deployment/protocol.ts";
import { commitSource, type GitRemote } from "../../lib/deployment/source-commit.ts";
import type { Stored } from "../build-journal.ts";
import { BuildReports, journalQueue } from "../build-reports.ts";
import { memoryJournal } from "./journal.ts";

export const target = {
  accountId: "acc", prefix: "app--stage--outposts", namespace: "hub-namespace", deployer: "hub-deployer",
  routerWorker: "hub-router", compatibilityDate: "2026-10-12",
};
export const repo = "Acme/An_Example.With--A-Long-Name-0123456789";
export const secret = "not-a-real-builds-token-do-not-persist";
export const source = async (container = "dev", text = "confidential-source-text") => {
  const worker = await outpostWorkerName(target, repo, container);
  const files = {
    ".factory/infra.ts": text,
    "outpost.js": "bundled-worker-content",
    Dockerfile: "FROM private-dockerfile",
    "wrangler.json": "private-wrangler-config",
  };
  return { worker, container, publishKey: "fake-build-only-key", router: "https://router.example", files, executables: [], hash: await sourceHash(files, []) };
};

export const localOutpost = async (t: TestContext, state?: { url: string; token: InstanceType<typeof sources.Env>["credentials"]["value"] }) => {
  const directory = mkdtempSync(join(tmpdir(), "factory-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, "state.db");
  const unit = await source();
  const { worker } = unit;
  const app = { id: "app", name: worker.replace(/-{2,}/g, "-"), durable_objects: { namespace_id: "do" } };
  const artifact = {
    id: "repo-id", name: worker, description: "", remote: `https://acc.artifacts.cloudflare.net/git/hub-namespace/${worker}.git`,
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
  const writes: string[] = [];
  const reports: { report: BuildReport; signature: string }[] = [];
  const builds: Build[] = [];
  let failure: { method: string; path: string; status: number; when: () => boolean } | undefined;
  const cloudflare = {
    repo: false, worker: false, built: false, trigger: false, app: false, tag: "tag", bindings, artifact, appRecord: app, triggerRecord: trigger,
    head: null as string | null, interrupt: "", unavailableRepo: "", builds, split: false, conflict: false, reserved: false,
    tags: [] as string[], version: "", files: {} as Record<string, string>,
    listBuilds: async () => builds,
    failNext(method: string, path: string, status: number, when = () => true) {
      failure = { method, path, status, when };
    },
    beforeStart: async (): Promise<void> => {},
  };
  const { journal, values, kv, fire } = memoryJournal();
  let outage = "";
  const interrupt = (where: string) => {
    if (cloudflare.interrupt === where) {
      if (["after repo", "after reservation", "after trigger"].includes(where)) outage = where;
      cloudflare.interrupt = "";
      throw new Error(`Interrupted ${where}`);
    }
  };
  const remote: GitRemote = {
    head: async () => cloudflare.head,
    prepare: async (source, nonce, timestamp) => {
      const files = "files" in source ? source.files : cloudflare.files;
      const { commit } = await commitSource(files, "files" in source ? source.executables : [], nonce, timestamp);
      return { commit, push: async (previous) => {
        if (previous !== cloudflare.head) throw new Error("Git head changed before the push.");
        cloudflare.files = files;
        interrupt("before push");
        writes.push("push");
        cloudflare.head = commit;
        interrupt("after push");
      } };
    },
  };
  const ok = (result: unknown) => Response.json({ success: true, result });
  const absent = () => Response.json({ success: false }, { status: 404 });
  const router = "https://router.example";
  const serialize = journalQueue();
  const rpc: Journal = (op) => serialize(() => journal.handle(op));
  const open = () => new BuildReports(journal, { ...target, router, sleepAfter: "10m", maxInstances: 5 }, secret, "test-root-key", serialize,
    async (build) => (await run({ action: "retry", build, target, repo })).started.length > 0);
  const gateway = {
    available: true,
    report: async (_request: Request) => ok({}),
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    if (outage === "trigger readback") return Response.json({ success: false }, { status: 429 });
    if (outage) throw new Error(`Interrupted ${outage}`);
    if (url === `${router}/builds`) {
      reports.push(JSON.parse(String(init.body)));
      return gateway.available ? gateway.report(new Request(url, init)) : new Response("Router offline", { status: 503 });
    }
    const path = new URL(url).pathname.replace("/client/v4/accounts/acc", "");
    const method = init.method ?? "GET";
    if (method === failure?.method && path === failure.path && failure.when()) {
      const { status } = failure;
      failure = undefined;
      return Response.json({ success: false }, { status });
    }
    if (method !== "GET") writes.push(`${method} ${path}`);
    if (cloudflare.unavailableRepo && path.endsWith(cloudflare.unavailableRepo)) return absent();
    if (path === "/client/v4/user/tokens/verify") return ok({ id: "user-token" });
    if (path === "/builds/tokens") return ok([{ cloudflare_token_id: "user-token", build_token_uuid: "token-uuid" }]);
    if (path === "/containers/applications") return ok(cloudflare.app ? [app] : []);
    if (path === "/containers/applications/app" && method === "DELETE") {
      cloudflare.app = false;
      return ok({});
    }
    if (path === "/workers/workers" && method === "POST") {
      if (cloudflare.interrupt === "forbidden") return Response.json({ success: false }, { status: 403 });
      if (cloudflare.conflict || cloudflare.reserved) return Response.json({ success: false }, { status: 409 });
      cloudflare.tags = JSON.parse(String(init.body)).tags;
      cloudflare.reserved = true;
      if (cloudflare.interrupt === "reservation timeout") return Response.json({ success: false }, { status: 408 });
      interrupt("after reservation");
      return ok({ name: worker, id: cloudflare.tag, tags: cloudflare.tags });
    }
    if (path === `/workers/workers/${worker}`) {
      return cloudflare.reserved || cloudflare.worker ? ok({ name: worker, id: cloudflare.tag, tags: cloudflare.tags }) : absent();
    }
    if (path === "/workers/workers/tag/versions") {
      if (method === "GET") return ok(cloudflare.worker ? [{ id: "serving" }] : []);
      interrupt("before placeholder");
      assert.ok(cloudflare.reserved);
      assert.equal(cloudflare.worker, false, "a live Worker must never be overwritten");
      assert.equal(new URL(url).searchParams.get("deploy"), "true");
      const { modules } = JSON.parse(String(init.body));
      assert.equal(atob(modules[0].content_base64), 'export default { fetch: () => new Response("building", { status: 503 }) };');
      cloudflare.worker = true;
      interrupt("after placeholder");
      return ok({ id: "serving" });
    }
    if (path === "/workers/workers/tag" && method === "DELETE") {
      cloudflare.worker = cloudflare.reserved = false;
      return ok({});
    }
    if (path === `/workers/scripts/${worker}/deployments`) {
      return ok({ deployments: [{ versions: [{ version_id: "serving", percentage: cloudflare.split ? 50 : 100 }] }] });
    }
    if (path === `/workers/scripts/${worker}/versions/serving`) return ok({ resources: cloudflare.built ? { bindings } : {}, annotations: { "workers/tag": cloudflare.version } });
    if (path === `/workers/scripts/${worker}` && method === "GET") return new Response('export default { fetch: () => new Response("building", { status: 503 }) };');
    if (path === "/artifacts/namespaces/hub-namespace/repos" && method === "POST") {
      if (JSON.parse(String(init.body)).name === cloudflare.unavailableRepo) throw new Error("Second repo unavailable");
      artifact.description = JSON.parse(String(init.body)).description;
      cloudflare.repo = true;
      interrupt("after repo");
      return ok(artifact);
    }
    if (path === `/artifacts/namespaces/hub-namespace/repos/${worker}`) {
      if (method === "DELETE") cloudflare.repo = false;
      return cloudflare.repo ? ok(artifact) : absent();
    }
    if ((path === "/builds/workers" && method === "POST") || (path === "/builds/workers/tag" && method === "PATCH")) {
      const settings = JSON.parse(String(init.body)).production_settings;
      trigger.deploy_command = settings.deploy_command;
      assert.equal(settings.environment_variables.FACTORY_PUBLISH_KEY.is_secret, true);
      cloudflare.trigger = true;
      if (cloudflare.interrupt === "trigger readback") outage = "trigger readback";
      interrupt("after trigger");
      return ok({});
    }
    if (path === "/builds/workers/tag/triggers") return ok(cloudflare.trigger ? [trigger] : []);
    if (path === "/builds/workers/tag/builds") return ok(await cloudflare.listBuilds());
    if (path === "/builds/triggers/trigger/builds" && method === "POST") {
      await cloudflare.beforeStart();
      interrupt("before start");
      if (cloudflare.interrupt === "reject") {
        cloudflare.interrupt = "";
        return Response.json({ success: false }, { status: 403 });
      }
      const build: Build = {
        build_uuid: `build-${builds.length}`, created_on: new Date(Date.now()).toISOString(),
        status: "stopped", build_outcome: "success",
      };
      builds.push(build);
      interrupt("after start");
      return ok(build);
    }
    if (path === "/builds/triggers/trigger" && method === "DELETE") {
      cloudflare.trigger = false;
      interrupt("after trigger delete");
      return ok({});
    }
    throw new Error(`Unexpected request ${method} ${path}`);
  });

  let afterJournal: (operation: JournalOperation) => void = () => {};
  const run = async (job: Deployment, dispatch: Journal = rpc) => {
    const deployment = await deploymentScope(target, job.repo);
    const runtime = state ? await NodeDurableRuntime.open({ deployment: { ...deployment, state } }) :
      new NodeDurableRuntime({ databasePath, deployment });
    const call: Journal = async (op) => {
      if (op.op === "accept") interrupt("before watch");
      const result = await dispatch(op);
      afterJournal(op);
      if (op.op === "accept") interrupt("after watch");
      return result;
    };
    try {
      const started = await reconcile(job, { token: secret, journal: call, remote: () => remote }, runtime);
      return { started, state: await runtime.state.values() };
    } finally {
      outage = "";
      runtime.close();
    }
  };
  const deploy = (sources: Source[] = [unit]) => run({ action: "deploy", repo, target, sources, ref: "ref" });
  const destroy = (tracked?: Deployment["tracked"]) => run({ action: "destroy", repo: repo.toLowerCase(), target, tracked });
  const adopt = (hash = unit.hash) =>
    run({ action: "adopt", repo, target, inventory: [{ worker, container: unit.container, hash }] });
  return {
    deploy, destroy, adopt, run, cloudflare, journal, values, kv, reports, poller: open(), open, rpc, gateway, databasePath,
    fire: (watch: { alarm(): Promise<void> } = open()) => fire(watch),
    source: unit, worker, writes,
    approve(commit = cloudflare.head!, uuid = "build-0", owner = trigger.deploy_command.split(" ").at(-1)!) {
      return serialize(() => journal.approve({ worker, owner, commit, uuid }));
    },
    async interruptDeployment(point: string) {
      cloudflare.interrupt = point;
      await assert.rejects(deploy(), new RegExp(`Interrupted ${point}`));
    },
    get pushes() { return writes.filter((event) => event === "push").length; },
    get starts() { return writes.filter((event) => event.endsWith("/trigger/builds")).length; },
    receipt: () => journal.read(worker),
    watch: (commit: string) => structuredClone(values.get(`${worker}/${commit}`)) as Stored | undefined,
    afterJournal: (callback: typeof afterJournal) => { afterJournal = callback; },
  };
};

export type LocalOutpost = Awaited<ReturnType<typeof localOutpost>>;

export const legacyOutpost = async (t: TestContext, state?: Parameters<typeof localOutpost>[1]) => {
  const outpost = await localOutpost(t, state);
  Object.assign(outpost.cloudflare, { repo: true, worker: true, built: true, trigger: true, app: true, head: "legacy" });
  return outpost;
};
