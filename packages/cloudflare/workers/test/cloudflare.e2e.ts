import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { deleteWorker, uploadPlaceholder } from "../../lib/deployment/ownership.ts";
import { checkBuildsAccess, legacyOutpost } from "./builds.ts";
import { credentials, redact, waitFor, workerFixture } from "./cloudflare.ts";
import { startDeployer } from "./container.ts";
import { artifactsRepo, cloudflareTests } from "./stage.ts";

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      live: { type: "boolean" }, "env-file": { type: "string", multiple: true },
      container: { type: "boolean" }, builds: { type: "boolean" },
    },
  });
  if (!values.live) throw new Error("Use pnpm test:cloudflare to run the live Cloudflare tests.");
  const account = credentials(values["env-file"]);
  const userToken = values.builds ? await checkBuildsAccess(account).catch((error) => { throw redact(error); }) : undefined;
  const test = cloudflareTests(account);

  test("a fresh Node connection reopens the hub's namespace while the outpost starts empty", async (stage) => {
    assert.equal(stage.created.before, undefined);
    assert.ok(await stage.namespace());

    const { before, after } = await stage.redeploy();

    assert.equal(before?.params.Name, stage.target.namespace);
    assert.equal(after?.params.Name, stage.target.namespace);
    assert.deepEqual(await stage.records(), []);
  });

  test("recreating a Git commit from the same inputs gives the hash already on Artifacts main", async (stage) => {
    const repo = await artifactsRepo(stage);
    stage.cleanup.defer(repo.remove);
    assert.equal(await repo.head(), null);

    for (const version of ["initial", "updated"]) {
      const files = { "worker.js": `export default { fetch() { return new Response("${version}") } }` };
      const nonce = crypto.randomUUID();
      const timestamp = Math.floor(Date.now() / 1000);
      const original = await repo.prepare(files, nonce, timestamp);
      await original.push();

      const replay = await repo.prepare(files, nonce, timestamp);
      assert.equal(replay.commit, original.commit);
      assert.equal(await repo.head(), original.commit);
    }
  });

  test("a different Worker ID blocks deletion even when the name and Artifacts repo match", async (stage) => {
    const { target, worker, container, repo, cleanup } = stage;
    const artifact = await artifactsRepo(stage);
    cleanup.defer(artifact.remove);
    const reserved = await workerFixture(account, worker);
    cleanup.defer(reserved.remove);
    assert.deepEqual(await reserved.versions(), []);
    await reserved.verify();
    await uploadPlaceholder(account.token, target, worker, reserved.id, async (operation) => {
      assert.deepEqual(operation, { op: "pin", worker, pins: { tag: reserved.id } });
      return { hash: "" };
    });
    const versions = await reserved.versions();
    assert.equal(versions.length, 1);

    const wrongId = { worker, container, repoId: artifact.id, tag: crypto.randomUUID() };
    await assert.rejects(deleteWorker(account.token, target, repo, wrongId), /Worker tag or linked Artifacts repo differs/);

    await reserved.verify();
    assert.deepEqual(await reserved.versions(), versions);
  });

  if (values.container) {
    test("the gateway rejects altered reports and blocks direct access to the private Container", async (stage) => {
      const { post, sign } = await startDeployer(stage);
      const report = { repo: stage.repo, container: stage.container, ref: "probe", state: "in_progress", expires: Date.now() + 300_000 } as const;
      const signature = await sign(report);

      const changed = await post("/builds", { report: { ...report, ref: "changed" }, signature });
      assert.equal(changed.status, 401);
      const valid = await post("/builds", { report, signature });
      assert.equal(valid.status, 200);
      assert.equal(await valid.text(), "ok");
      const direct = await post("/private");
      assert.equal(direct.status, 404);
      assert.equal(await direct.text(), "not found");
    });

    test("an interrupted deployment cannot delete a Worker that someone else reserved", async (stage) => {
      const hub = await startDeployer(stage);
      await hub.interrupt("before-worker");
      await assert.rejects(hub.deploy(), /BuildWatch refused pin with status 503/);
      const saved = await hub.receipt();
      const records = await stage.records();
      assert.ok(saved.pins?.repoId);

      const stranger = await workerFixture(account, stage.worker);
      stage.cleanup.defer(stranger.remove);
      await assert.rejects(hub.remove(), /Verify the reserved Worker ID/);

      await stranger.verify();
      assert.deepEqual(await stranger.versions(), []);
      assert.equal((await stage.readRepo())?.id, saved.pins.repoId);
      assert.deepEqual(await hub.receipt(), saved);
      assert.deepEqual(await stage.records(), records);
    });

    test("retrying a lost response reuses the Artifacts repo and keeps credentials out of state", async (stage) => {
      const hub = await startDeployer(stage);
      assert.equal(await stage.readRepo(), undefined);
      assert.deepEqual(await stage.records(), []);

      await hub.interrupt("before-worker");
      await assert.rejects(hub.deploy(), /BuildWatch refused pin with status 503/);
      const original = await stage.readRepo();
      assert.ok(original);
      await assert.rejects(hub.deploy(), /BuildWatch refused pin with status 503/);

      const saved = await hub.receipt();
      const records = await stage.records();
      assert.equal(saved.creating, "worker");
      assert.equal(saved.pins?.repoId, original.id);
      assert.equal((await stage.readRepo())?.id, original.id);
      assert.equal(records.find((r) => r.id === `artifact:${stage.worker}`)?.output.RepoId, original.id);
      assert.ok(!JSON.stringify(records).includes(account.token));
      assert.ok(!JSON.stringify(records).includes(stage.state.token));
    });

    test("removing the interrupted container clears its resources but keeps the repo managed", async (stage) => {
      const hub = await startDeployer(stage);
      await hub.interrupt("before-worker");
      await assert.rejects(hub.deploy(), /BuildWatch refused pin with status 503/);
      assert.ok(await stage.readRepo());

      assert.deepEqual(await hub.clearContainers(), []);

      await waitFor("the interrupted repo to disappear", async () => !await stage.readRepo());
      assert.deepEqual(await hub.repos(), [stage.repo]);
      assert.deepEqual(await hub.receipt(), { hash: "" });
      assert.deepEqual(await stage.records(), []);

      await hub.remove();
      assert.deepEqual(await hub.repos(), []);
      assert.deepEqual(await stage.records(), []);
    });
  }

  if (userToken) {
    test("adoption leaves the Git head, Worker versions, trigger and build history unchanged", async (stage) => {
      const existing = await legacyOutpost(stage, userToken);
      const versions = await existing.versions();
      assert.deepEqual(await existing.history(), []);

      await existing.adopt();

      assert.equal((await existing.deployer.receipt()).pins?.trigger, existing.trigger);
      assert.equal(await existing.readTrigger(), existing.trigger);
      assert.equal(await existing.head(), existing.commit);
      assert.deepEqual(await existing.versions(), versions);
      assert.deepEqual(await existing.history(), []);
    });

    test("retrying after a push recovers the same commit and publishes exactly once", async (stage) => {
      const existing = await legacyOutpost(stage, userToken);
      await existing.adopt();
      const before = await existing.versions();
      const hub = existing.deployer;
      await hub.interrupt("after-push");
      await assert.rejects(hub.deploy(), /BuildWatch refused accept with status 503/);
      const { pending } = await hub.receipt();
      assert.ok(pending && !pending.manual);
      assert.equal(pending.previous, existing.commit);
      assert.equal(await existing.head(), pending.commit);

      await hub.resume();
      await hub.deploy();
      assert.equal((await hub.receipt()).commit, pending.commit);
      assert.equal((await hub.receipt()).pending, undefined);
      const report = await existing.report();
      assert.equal(report.commit, pending.commit);
      assert.equal(report.container, stage.container);
      assert.equal(report.state, "success");
      const live = await existing.inspect();
      assert.ok(live.appId && live.namespaceId);
      const versions = await existing.versions();
      assert.equal(versions.length, before.length + 1);

      assert.deepEqual(await hub.deploy(), []);
      assert.equal(await existing.head(), pending.commit);
      const builds = await existing.history();
      assert.equal(builds.length, 1);
      assert.equal(builds[0]?.build_outcome, "success");
      assert.equal(builds[0]?.build_trigger_metadata?.commit_hash, pending.commit);
      assert.deepEqual(await existing.versions(), versions);
    });
  }
}
