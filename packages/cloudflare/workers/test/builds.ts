import assert from "node:assert/strict";
import { recordSecretValue } from "@notation/core";
import type { BuildReport } from "@notation/factory/router";
import { verifyUserToken } from "../../lib/builds-token.ts";
import { createRepo, deleteRepo, getRepo, repoToken } from "../../lib/deployment/artifacts.ts";
import { buildsFor, createTrigger, triggerFor } from "../../lib/deployment/builds.ts";
import { cloudflare, cloudflareList, cloudflareOrNone } from "../../lib/deployment/cloudflare-api.ts";
import { checkedRepo, inspect, uploadPlaceholder } from "../../lib/deployment/ownership.ts";
import { outpostWorkerName, type Receipt, sourceHash, type Target, type WatchedBuild } from "../../lib/deployment/protocol.ts";
import { gitRemote } from "../../lib/deployment/source-commit.ts";
import { type Account, testName, waitFor, workerFixture } from "./cloudflare.ts";
import { startDeployer } from "./container.ts";
import { removeImage } from "./image.ts";

type Registration = { build_token_uuid: string; cloudflare_token_id: string; build_token_name: string };

export const checkBuildsAccess = async (account: Account) => {
  const token = account.buildsToken;
  if (!token) throw new Error("--builds requires a Cloudflare user API token in CLOUDFLARE_BUILDS_TOKEN.");
  await verifyUserToken(token);
  await cloudflareList<Registration>(token, `/accounts/${account.accountId}/builds/tokens`);
  return token;
};

const registeredToken = async (cleanup: AsyncDisposableStack, token: string, accountId: string) => {
  const id = await verifyUserToken(token);
  assert.ok(id);
  const path = `/accounts/${accountId}/builds/tokens`;
  const list = () => cloudflareList<Registration>(token, path);
  if ((await list()).some((item) => item.cloudflare_token_id === id)) return;

  // Register under a unique name before Factory calls createTrigger, so cleanup can distinguish the test's token.
  const name = testName();
  const entry = await cloudflare<Registration>(token, "POST", path, {
    build_token_name: name, build_token_secret: token, cloudflare_token_id: id,
  });
  const uuid = entry.build_token_uuid;
  assert.match(uuid, /^[a-f0-9-]{36}$/);
  assert.ok(entry.build_token_name === name && entry.cloudflare_token_id === id);
  const read = async () => (await list()).find((item) => item.build_token_uuid === uuid);
  cleanup.defer(async () => {
    const current = await read();
    assert.ok(current?.build_token_name === name && current.cloudflare_token_id === id);
    await cloudflare(token, "DELETE", `${path}/${uuid}`);
    await waitFor("build token removal", async () => !await read());
  });
  await waitFor("build token registration", async () => (await read())?.cloudflare_token_id === id);
};

const buildTimeout = 20 * 60_000;

export const workersBuild = async (
  account: Account, target: Target, state: { url: string; token: string }, image: string, repo: string, token: string,
) => {
  await using cleanup = new AsyncDisposableStack();
  const { accountId, namespace } = target;
  const container = "dev";
  const worker = await outpostWorkerName(target, repo, container);
  const files = {
    "placeholder.js": 'export default { fetch: () => new Response("building", { status: 503 }) };',
    "wrangler.json": JSON.stringify({ name: worker, main: "placeholder.js", compatibility_date: target.compatibilityDate }),
  };
  const hash = await sourceHash(files, []);
  const { request } = await startDeployer(cleanup, account, target, state, image, repo, { token, hash });
  await registeredToken(cleanup, token, accountId);
  const root = `/accounts/${accountId}`;
  const read = () => getRepo(token, accountId, namespace, worker);
  assert.equal(await read(), undefined);
  const artifact = checkedRepo(target, worker, await createRepo(token, accountId, namespace, worker));
  const repoId = artifact.id;
  let adopted = false;
  let reserved: Awaited<ReturnType<typeof workerFixture>> | undefined;
  let trigger: string | undefined;
  const receipt = () => request<Receipt>("/receipt");

  // Until adoption finishes, the test owns the setup. Always stop before deleting a dependency of a live resource.
  cleanup.defer(async () => {
    if (reserved) {
      const tag = reserved.id;
      await reserved.verify();
      await waitFor("Workers Builds to stop", async () =>
        (await buildsFor(token, accountId, tag)).every((build) => build.status === "stopped"), buildTimeout);
      const linked = () => triggerFor(token, target, worker, tag, repoId);
      assert.equal(await linked(), trigger);
      if (adopted) {
        const { pins } = await receipt();
        const live = await inspect(token, target, repo, { ...pins, worker, container, repoId, tag, trigger });
        if (live.appId) {
          const path = `${root}/containers/applications/${encodeURIComponent(live.appId)}`;
          const app = await cloudflare<{ configuration: { image: string } }>(token, "GET", path);
          const version = (await reserved.versions())[0];
          assert.ok(version);
          await request("/remove");
          await waitFor("outpost application deletion", async () => !await cloudflareOrNone(token, "GET", path));
          // Wrangler tags the image with the first component of the Worker version UUID.
          await removeImage(account, worker, version.id.slice(0, 8), app.configuration.image);
        } else {
          await request("/remove");
        }
      } else {
        if (trigger) {
          await cloudflare(token, "DELETE", `${root}/builds/triggers/${encodeURIComponent(trigger)}`);
          await waitFor("trigger deletion", async () => !await linked());
        }
        await reserved.remove();
      }
      const path = `${root}/workers/workers/${tag}`;
      await waitFor("outpost Worker deletion", async () => !await cloudflareOrNone(token, "GET", path));
    }
    if (!adopted) {
      const current = await read();
      assert.ok(current);
      checkedRepo(target, worker, current, repoId);
      await deleteRepo(token, accountId, namespace, worker);
    }
    await waitFor("Artifacts repo deletion", async () => !await read());
  });
  const remote = async () => {
    const write = await repoToken(token, accountId, namespace, worker);
    recordSecretValue(write);
    return gitRemote(artifact.remote, write);
  };
  const initial = await (await remote()).prepare(
    { worker, container, hash, files, executables: [] }, crypto.randomUUID(), Math.floor(Date.now() / 1000),
  );
  await initial.push();

  reserved = await workerFixture(account, worker);
  const tag = reserved.id;
  const history = () => buildsFor(token, accountId, tag);
  await reserved.verify();
  await uploadPlaceholder(token, target, worker, tag, async () => ({ hash }));
  trigger = await createTrigger(token, target, worker, tag, repoId);
  const readTrigger = () => triggerFor(token, target, worker, tag, repoId);

  const before = await reserved.versions();
  assert.deepEqual(await history(), []);
  await request("/seed");
  await waitFor("legacy adoption", async () => {
    await request("/adopt");
    return (await receipt()).imported === hash;
  });
  adopted = true;
  assert.equal((await receipt()).pins?.trigger, trigger);
  assert.equal(await readTrigger(), trigger);
  assert.equal(await (await remote()).head(), initial.commit);
  assert.deepEqual(await reserved.versions(), before);
  assert.deepEqual(await history(), []);

  await assert.rejects(request("/apply"), /BuildWatch refused accept with status 503/);
  const pending = (await receipt()).pending;
  assert.ok(pending && pending.previous === initial.commit && !pending.manual);
  assert.equal(await (await remote()).head(), pending.commit);
  await request("/resume");
  await request("/apply");
  assert.equal((await receipt()).commit, pending.commit);
  assert.equal((await receipt()).pending, undefined);

  const report = await waitFor("a signed terminal report", () => request<BuildReport | null>("/report"), buildTimeout);
  assert.equal(report.commit, pending.commit);
  assert.equal(report.container, container);
  assert.equal(report.state, "success");
  const live = await inspect(token, target, repo, { worker, container, repoId, tag, trigger });
  assert.ok(live.appId && live.namespaceId);
  const versions = await reserved.versions();
  assert.equal(versions.length, before.length + 1);
  assert.deepEqual(await request<WatchedBuild[]>("/apply"), []);
  assert.equal(await (await remote()).head(), pending.commit);
  const builds = await history();
  assert.equal(builds.length, 1);
  assert.equal(builds[0]?.build_outcome, "success");
  assert.equal(builds[0]?.build_trigger_metadata?.commit_hash, pending.commit);
  assert.deepEqual(await reserved.versions(), versions);
};
