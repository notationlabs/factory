import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { deleteWorker, uploadPlaceholder } from "../../lib/deployment/ownership.ts";
import { publication } from "../../lib/deployment/protocol.ts";
import { checkBuildsAccess, legacyOutpost, newOutpost } from "./builds.ts";
import { credentials, redact, waitFor, workerFixture } from "./cloudflare.ts";
import { startDeployer } from "./container.ts";
import { artifactsRepo, cloudflareTests, loseRepoReply, trackOutposts } from "./stage.ts";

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

  test("resuming a push reuses the Artifacts commit while a build retry pushes a new one", async (stage) => {
    const repo = await artifactsRepo(stage);
    stage.cleanup.defer(repo.remove);
    assert.equal(await repo.head(), null);

    for (const version of ["initial", "updated"]) {
      const files = { "worker.js": `export default { fetch() { return new Response("${version}") } }` };
      const nonce = crypto.randomUUID();
      const timestamp = Math.floor(Date.now() / 1000);
      const original = await repo.prepare(files, nonce, timestamp);
      await original.push(await repo.head());

      const replay = await repo.prepare(files, nonce, timestamp);
      assert.equal(replay.commit, original.commit);
      assert.equal(await repo.head(), original.commit);
    }

    const failed = (await repo.head())!;
    const retry = await repo.retry(failed);
    assert.notEqual(retry, failed);
    assert.equal(await repo.head(), retry);
  });

  test("a different Worker ID blocks deletion even when the name and Artifacts repo match", async (stage) => {
    const { target, worker, container, repo, cleanup } = stage;
    const artifact = await artifactsRepo(stage);
    cleanup.defer(artifact.remove);
    const marker = `factory-${crypto.randomUUID().replaceAll("-", "")}`;
    const reserved = await workerFixture(account, worker, false, [marker]);
    cleanup.defer(reserved.remove);
    assert.deepEqual(await reserved.versions(), []);
    assert.deepEqual((await reserved.verify()).tags, [marker]);
    await uploadPlaceholder(account.token, target, reserved.id);
    const versions = await reserved.versions();
    assert.equal(versions.length, 1);

    const wrongId = { worker, container, repoId: artifact.id, tag: crypto.randomUUID() };
    await assert.rejects(deleteWorker(account.token, target, repo, wrongId), /Worker ID differs/);

    await reserved.verify();
    assert.deepEqual(await reserved.versions(), versions);
  });

  test("a lost repo response leaves a matching marker in remote state and no credentials", async (stage) => {
    const original = await loseRepoReply(stage);

    const records = await stage.records();

    assert.equal(records.length, 1);
    assert.equal(records[0]?.lastOperation, "creating");
    assert.match(original.description!, /^factory-[a-f0-9]{32}$/);
    assert.equal(records[0]?.params.Owner, original.description);
    assert.ok(!JSON.stringify(records).includes(account.token));
    assert.ok(!JSON.stringify(records).includes(stage.state.token));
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
      const original = await loseRepoReply(stage);
      const records = await stage.records();

      const stranger = await workerFixture(account, stage.worker);
      stage.cleanup.defer(stranger.remove);
      await assert.rejects(hub.clearContainers(), /reservation/);

      await stranger.verify();
      assert.deepEqual(await stranger.versions(), []);
      assert.equal((await stage.readRepo())?.id, original.id);
      assert.deepEqual(await stage.records(), records);
    });

    test("signed teardown drains an interrupted repo before releasing the cleanup record", async (stage) => {
      const hub = await startDeployer(stage);
      const destroy = await trackOutposts(stage, hub.lifecycle);
      await hub.clearContainers();
      await loseRepoReply(stage);
      assert.deepEqual(await hub.repos(), [stage.repo]);

      await destroy();

      assert.deepEqual(await hub.repos(), []);
      assert.deepEqual(await stage.records(), []);
      assert.equal(await stage.readRepo(), undefined);
    });

    test("removing the interrupted container clears its resources but keeps the repo managed", async (stage) => {
      const hub = await startDeployer(stage);
      await loseRepoReply(stage);

      assert.deepEqual(await hub.clearContainers(), []);

      await waitFor("the interrupted repo to disappear", async () => !await stage.readRepo());
      assert.deepEqual(await hub.repos(), [stage.repo]);
      assert.deepEqual(await hub.receipt(), { state: "ready" });
      assert.deepEqual(await stage.records(), []);

      await hub.remove();
      assert.deepEqual(await hub.repos(), []);
      assert.deepEqual(await stage.records(), []);
    });
  }

  if (userToken) {
    test("a first build publishes the version that Factory authorized", async (stage) => {
      const hub = await newOutpost(stage, userToken);

      const [first] = await hub.deployer.deploy();
      const report = await hub.report();

      assert.equal(report.state, "success");
      assert.equal(report.commit, first?.commit);
      const live = await hub.inspect();
      assert.ok(live.appId && live.namespaceId && live.gated && live.version);
      assert.equal(live.version, publication(await hub.deployer.receipt())?.version);
      assert.deepEqual(await hub.deployer.deploy(), []);
    });

    test("adoption leaves the Git head, Worker versions, trigger and build history unchanged", async (stage) => {
      const existing = await legacyOutpost(stage, userToken);
      const versions = await existing.versions();
      assert.deepEqual(await existing.history(), []);

      await existing.adopt();

      assert.equal((await stage.records()).find((item) => item.id === `build:${stage.worker}`)?.output.Trigger, existing.trigger);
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
      const staged = await hub.receipt();
      assert.equal(staged.state, "staging");
      const pending = staged.intent;
      assert.equal(pending.trigger, existing.trigger);
      assert.equal(pending.previous, existing.commit);
      assert.equal(await existing.head(), pending.commit);

      await hub.resume();
      await hub.deploy();
      const saved = await hub.receipt();
      assert.equal(saved.state, "ready");
      assert.equal(publication(saved)?.commit, pending.commit);
      const report = await existing.report();
      assert.equal(report.commit, pending.commit);
      assert.equal(report.container, stage.container);
      assert.equal(report.state, "success");
      const live = await existing.inspect();
      assert.ok(live.appId && live.namespaceId && live.gated && live.version);
      assert.equal(live.version, publication(await hub.receipt())?.version);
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
