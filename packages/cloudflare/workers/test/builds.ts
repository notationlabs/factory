import assert from "node:assert/strict";
import type { BuildReport } from "@notation/factory/router";
import { verifyUserToken } from "../../lib/builds-token.ts";
import { buildsFor, createTrigger, triggerFor } from "../../lib/deployment/builds.ts";
import { cloudflare, cloudflareList, cloudflareOrNone } from "../../lib/deployment/cloudflare-api.ts";
import { inspect, uploadPlaceholder } from "../../lib/deployment/ownership.ts";
import { sourceHash } from "../../lib/deployment/protocol.ts";
import { artifactsRepo, type Stage } from "./stage.ts";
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

async function buildsHub(stage: Stage, token: string, hash?: string) {
  const { account, cleanup, target, worker, container, repo } = stage;
  const { accountId } = target;
  const deployer = await startDeployer(stage, { token, hash });
  await registeredToken(cleanup, token, accountId);
  const owner = async () => {
    const record = (await stage.records()).find((r) => r.params.Worker === worker);
    return typeof record?.params.Owner === "string" ? record.params.Owner : undefined;
  };
  const observe = async () => {
    const { pins } = await deployer.receipt();
    return inspect(token, target, repo, { ...pins, worker, container, owner: await owner() });
  };
  const waitForBuilds = (tag: string) => waitFor("Workers Builds to stop", async () =>
    (await buildsFor(token, accountId, tag)).every((build) => build.status === "stopped"), buildTimeout);

  async function remove() {
    if (!(await deployer.repos()).includes(repo)) return;
    const { tag } = await observe();
    if (tag) await waitForBuilds(tag);
    const { appId } = await observe();
    const root = `/accounts/${accountId}`;
    if (appId && tag) {
      const path = `${root}/containers/applications/${encodeURIComponent(appId)}`;
      const app = await cloudflare<{ configuration: { image: string } }>(token, "GET", path);
      const [version] = await cloudflareList<{ id: string }>(token, `${root}/workers/workers/${tag}/versions`);
      assert.ok(version);
      await deployer.remove();
      await waitFor("outpost application deletion", async () => !await cloudflareOrNone(token, "GET", path));
      // Wrangler tags the image with the first component of the Worker version UUID.
      await removeImage(account, worker, version.id.slice(0, 8), app.configuration.image);
    } else await deployer.remove();
    if (tag) await waitFor("outpost Worker deletion", async () => !await cloudflareOrNone(token, "GET", `${root}/workers/workers/${tag}`));
    await waitFor("Artifacts repo deletion", async () => !await stage.readRepo());
  }

  return {
    deployer, owner, waitForBuilds, remove, inspect: observe,
    report: () => waitFor("a signed terminal report", () => deployer.request<BuildReport | null>("/report"), buildTimeout),
  };
}

export const newOutpost = async (stage: Stage, token: string) => {
  const hub = await buildsHub(stage, token);
  stage.cleanup.defer(hub.remove);
  return hub;
};

export const legacyOutpost = async (stage: Stage, token: string) => {
  const { account, cleanup, target, worker } = stage;
  const { accountId } = target;
  const files = {
    "placeholder.js": 'export default { fetch: () => new Response("building", { status: 503 }) };',
    "wrangler.json": JSON.stringify({ name: worker, main: "placeholder.js", compatibility_date: target.compatibilityDate }),
  };
  const hash = await sourceHash(files, []);
  const hub = await buildsHub(stage, token, hash);
  const artifact = await artifactsRepo(stage, token);
  let adopted = false;
  let reserved: Awaited<ReturnType<typeof workerFixture>> | undefined;
  let trigger: string | undefined;
  const readTrigger = async () => (await triggerFor(token, target, worker, reserved!.id, artifact.id, await hub.owner()))?.id;

  // Factory owns cleanup only once adoption succeeds.
  cleanup.defer(async () => {
    if (adopted) return hub.remove();
    if (reserved) {
      await reserved.verify();
      await hub.waitForBuilds(reserved.id);
      assert.equal(await readTrigger(), trigger);
      if (trigger) {
        await cloudflare(token, "DELETE", `/accounts/${accountId}/builds/triggers/${encodeURIComponent(trigger)}`);
        await waitFor("trigger deletion", async () => !await readTrigger());
      }
      await reserved.remove();
    }
    await artifact.remove();
  });

  const initial = await artifact.prepare(files, crypto.randomUUID(), Math.floor(Date.now() / 1000));
  await initial.push(null);
  reserved = await workerFixture(account, worker);
  const tag = reserved.id;
  await reserved.verify();
  await uploadPlaceholder(token, target, tag);
  await createTrigger(token, target, worker, tag, artifact.id, { deploy_command: "npx wrangler deploy" });
  trigger = await readTrigger();
  assert.ok(trigger);
  await hub.deployer.request("/seed");
  return {
    ...hub, trigger, readTrigger, versions: reserved.versions, head: artifact.head, commit: initial.commit,
    history: () => buildsFor(token, accountId, tag),
    async adopt() {
      await waitFor("legacy adoption", async () => {
        await hub.deployer.request("/adopt");
        const { source } = await hub.deployer.receipt();
        return source?.kind === "imported" && source.hash === hash;
      });
      adopted = true;
    },
  };
};
