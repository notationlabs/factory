import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Build } from "../lib/deployment/builds.ts";
import { type Journal, outpostWorkerName } from "../lib/deployment/protocol.ts";
import { BuildJournal, type Stored, watchKey } from "./build-journal.ts";
import { BuildReports, journalQueue } from "./build-reports.ts";
import type { KVNamespace } from "./types.ts";

const settings = {
  accountId: "account", namespace: "namespace", prefix: "outposts", deployer: "deployer", routerWorker: "router",
  compatibilityDate: "2026-10-12", router: "https://router.example", sleepAfter: "10m", maxInstances: 5,
};
const build = {
  worker: await outpostWorkerName(settings, "owner/repo", "dev"),
  tag: "tag", container: "dev", repo: "owner/repo", ref: "ref", hash: "hash", commit: "commit", build: "original",
};
const intent = { ...build, previous: null, manual: true, nonce: "nonce", timestamp: 1 };
const key = watchKey(build);
const ok = (result: unknown) => Response.json({ success: true, result });

const fixture = async () => {
  const values = new Map<string, unknown>();
  const journal = new BuildJournal({
    get: async (key) => values.get(key),
    put: async (key, value) => void values.set(key, structuredClone(value)),
    delete: async (key) => values.delete(key),
    list: async (options) => new Map([...values].filter(([k]) => k.startsWith(options?.prefix ?? ""))),
    getAlarm: async () => null,
    setAlarm: async () => {},
  }, { delete: async () => {} } as unknown as KVNamespace);
  const serialize = journalQueue();
  const rpc: Journal = (operation) => serialize(() => journal.handle(operation));
  await rpc({ op: "reserve", intent });
  await rpc({ op: "accept", build });
  const open = () => new BuildReports(journal, settings, "test-token", "test-key", serialize);
  const watch = () => values.get(key) as Stored | undefined;
  return { rpc, open, poller: open(), watch, storage: journal.storage };
};

for (const status of ["running", "stopped"]) {
  test(`a ${status} build reported before the deploy reply no longer appears queued`, async (t) => {
    const { poller, rpc, watch } = await fixture();
    const reports: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${settings.router}/builds`) {
        const { report } = JSON.parse(String(init.body));
        assert.equal(report.commit, build.commit);
        reports.push(report.state);
        return ok({});
      }
      return ok([{ build_uuid: build.build, status, build_outcome: "success" }]);
    });
    assert.deepEqual((await rpc({ op: "read", worker: build.worker })).queued, build);
    await poller.alarm();
    assert.deepEqual(reports, [status === "running" ? "in_progress" : "success"]);
    assert.equal((await rpc({ op: "read", worker: build.worker })).queued, undefined);
    assert.equal(!!watch(), status === "running");
  });
}

for (const outcome of ["success", "cancelled"]) {
  test(`a ${outcome} result survives a router outage beyond the build timeout and a restart`, async (t) => {
    const { rpc, open, storage, watch } = await fixture();
    await storage.put(key, { ...watch(), since: 0 });
    const reports: string[] = [];
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      if (url === `${settings.router}/builds`) {
        reports.push(JSON.parse(String(init.body)).report.state);
        return reports.length === 1 ? new Response("busy", { status: 503 }) : ok({});
      }
      reads++;
      return ok([{ build_uuid: build.build, status: "stopped", build_outcome: outcome }]);
    });
    await open().alarm();
    assert.equal(watch()?.terminal?.state, outcome);
    assert.equal((await rpc({ op: "read", worker: build.worker })).hash, outcome === "success" ? build.hash : "");
    await open().alarm();
    assert.deepEqual(reports, [outcome, outcome]);
    assert.equal(reads, 1);
    assert.equal(watch(), undefined);
    const receipt = await rpc({ op: "read", worker: build.worker });
    assert.equal(receipt.queued, undefined);
    assert.equal(receipt.hash, outcome === "success" ? build.hash : "");
  });
}

const gate = () => {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
};

const retryFixture = async (t: TestContext, beforeList?: (rpc: Journal) => Promise<void>) => {
  const f = await fixture();
  await f.storage.put(key, { ...build, since: 0, retryAt: 1 });
  const live = {
    trigger: "trigger", repoId: "repo-id", builds: [{
      build_uuid: "original", build_trigger_metadata: { commit_hash: build.commit },
      status: "stopped", build_outcome: "fail", created_on: new Date().toISOString(),
    }] as Build[],
    starts: 0, response: gate(),
  };
  t.mock.method(globalThis, "fetch", async (url: string) => {
    const { pathname } = new URL(url);
    if (url === `${settings.router}/builds`) return ok({});
    if (pathname.endsWith(`/repos/${build.worker}`)) return ok({
      id: live.repoId, name: build.worker, remote: `https://account.artifacts.cloudflare.net/git/namespace/${build.worker}.git`,
    });
    if (pathname.endsWith("/containers/applications")) return ok([]);
    if (pathname.endsWith(`/workers/services/${build.worker}`)) return ok({ default_environment: { script: { tag: build.tag } } });
    if (pathname.endsWith("/deployments")) return ok({ deployments: [{ versions: [{ version_id: "initial", percentage: 100 }] }] });
    if (pathname.endsWith("/versions/initial")) return ok({ resources: { bindings: [] } });
    if (pathname.endsWith(`/workers/scripts/${build.worker}`)) {
      return new Response('export default { fetch: () => new Response("building", { status: 503 }) };');
    }
    if (pathname.endsWith("/workers/tag/triggers")) return ok([{
      trigger_uuid: live.trigger, external_script_id: build.tag, branch_includes: ["main"], build_command: "",
      deploy_command: "npx wrangler deploy", root_directory: "/",
      repo_connection: {
        repo_id: live.repoId, repo_name: build.worker, provider_type: "cloudflare_artifacts", provider_account_id: settings.namespace,
      },
    }]);
    if (pathname.endsWith("/workers/tag/builds")) {
      await beforeList?.(f.rpc);
      return ok(live.builds);
    }
    if (pathname.endsWith("/triggers/trigger/builds")) {
      live.starts++;
      await live.response.ready;
      throw new Error("Lost response");
    }
    throw new Error(`Unexpected request to ${url}`);
  });
  return { ...f, live };
};

test("a new publication during retry preflight keeps its queued receipt and prevents the POST", async (t) => {
  const next = { ...build, commit: "new", hash: "new-hash" };
  const { watch, poller, rpc, live } = await retryFixture(t, async (rpc) => {
    await rpc({ op: "reserve", intent: { ...intent, ...next } });
    await rpc({ op: "accept", build: next });
  });
  await poller.alarm();
  assert.equal(live.starts, 0);
  assert.equal(watch(), undefined);
  assert.deepEqual((await rpc({ op: "read", worker: build.worker })).queued, next);
});

test("cleanup cannot pass a retry reservation or a lost start, even past the watch timeout", async (t) => {
  const { storage, watch, rpc, poller, live } = await retryFixture(t);
  const saving = gate();
  const resume = gate();
  const put = storage.put;
  storage.put = async (key, value) => {
    if ((value as Stored).starting) {
      saving.open();
      await resume.ready;
    }
    await put(key, value);
  };
  const alarm = poller.alarm();
  await saving.ready;
  const remove = () => rpc({ op: "deleting", worker: build.worker, builds: live.builds });
  const deleting = assert.rejects(remove());
  await new Promise((resolve) => setImmediate(resolve));
  resume.open();
  await deleting;
  assert.equal(live.starts, 1);
  assert.equal(watch()?.trigger, "trigger");
  assert.equal(watch()?.repoId, "repo-id");
  assert.deepEqual(watch()?.starting?.before, ["original"]);
  live.response.open();
  await alarm;
  await poller.alarm();
  await assert.rejects(remove());
  await assert.rejects(rpc({ op: "forget", worker: build.worker }));
  await assert.rejects(rpc({ op: "reserve", intent: { ...intent, commit: "new" } }));

  live.builds.push({ ...live.builds[0]!, build_uuid: "retry" });
  live.trigger = "replacement";
  await poller.alarm();
  assert.ok(watch()?.starting);
  live.trigger = "trigger";
  live.repoId = "replacement";
  await poller.alarm();
  assert.ok(watch()?.starting);
  live.repoId = "repo-id";
  await poller.alarm();
  assert.equal(watch()?.starting, undefined);
  assert.equal(watch()?.build, "retry");
  assert.equal(live.starts, 1);
  const retry = live.builds.pop()!;
  await assert.rejects(remove(), /Waiting for the build/);
  live.builds.push(retry);
  assert.equal((await remove()).deleting, true);
});
