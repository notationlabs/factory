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

export const legacyOutpost = async (stage: Stage, token: string) => {
  const { account, cleanup, target, worker, container, repo } = stage;
  const { accountId } = target;
  const files = {
    "placeholder.js": 'export default { fetch: () => new Response("building", { status: 503 }) };',
    "wrangler.json": JSON.stringify({ name: worker, main: "placeholder.js", compatibility_date: target.compatibilityDate }),
  };
  const hash = await sourceHash(files, []);
  const deployer = await startDeployer(stage, { token, hash });
  await registeredToken(cleanup, token, accountId);
  const root = `/accounts/${accountId}`;
  const artifact = await artifactsRepo(stage, token);
  const repoId = artifact.id;
  let adopted = false;
  let reserved: Awaited<ReturnType<typeof workerFixture>> | undefined;
  let trigger: string | undefined;
  const owner = async () => {
    const value = (await stage.records()).find((r) => r.id === `build:${worker}`)?.params.Owner;
    return typeof value === "string" ? value : undefined;
  };
  const linked = async (tag: string) => (await triggerFor(token, target, worker, tag, repoId, await owner()))?.trigger_uuid;

  // Until adoption finishes, the test owns the setup. Always stop before deleting a dependency of a live resource.
  cleanup.defer(async () => {
    if (reserved) {
      const tag = reserved.id;
      await reserved.verify();
      await waitFor("Workers Builds to stop", async () =>
        (await buildsFor(token, accountId, tag)).every((build) => build.status === "stopped"), buildTimeout);
      assert.equal(await linked(tag), trigger);
      if (adopted) {
        const { pins } = await deployer.receipt();
        const live = await inspect(token, target, repo, { ...pins, worker, container, repoId, tag, trigger, owner: await owner() });
        if (live.appId) {
          const path = `${root}/containers/applications/${encodeURIComponent(live.appId)}`;
          const app = await cloudflare<{ configuration: { image: string } }>(token, "GET", path);
          const version = (await reserved.versions())[0];
          assert.ok(version);
          await deployer.remove();
          await waitFor("outpost application deletion", async () => !await cloudflareOrNone(token, "GET", path));
          // Wrangler tags the image with the first component of the Worker version UUID.
          await removeImage(account, worker, version.id.slice(0, 8), app.configuration.image);
        } else {
          await deployer.remove();
        }
      } else {
        if (trigger) {
          await cloudflare(token, "DELETE", `${root}/builds/triggers/${encodeURIComponent(trigger)}`);
          await waitFor("trigger deletion", async () => !await linked(tag));
        }
        await reserved.remove();
      }
      const path = `${root}/workers/workers/${tag}`;
      await waitFor("outpost Worker deletion", async () => !await cloudflareOrNone(token, "GET", path));
    }
    if (adopted) await waitFor("Artifacts repo deletion", async () => !await stage.readRepo());
    else await artifact.remove();
  });

  const initial = await artifact.prepare(files, crypto.randomUUID(), Math.floor(Date.now() / 1000));
  await initial.push(null);

  reserved = await workerFixture(account, worker);
  const tag = reserved.id;
  const history = () => buildsFor(token, accountId, tag);
  await reserved.verify();
  await uploadPlaceholder(token, target, tag);
  await createTrigger(token, target, worker, tag, repoId, { deploy_command: "npx wrangler deploy" });
  const readTrigger = () => linked(tag);
  trigger = await readTrigger();
  assert.ok(trigger);
  await deployer.request("/seed");
  return {
    deployer, trigger, readTrigger, history, versions: reserved.versions, head: artifact.head, commit: initial.commit,
    inspect: async () => inspect(token, target, repo, { worker, container, repoId, tag, trigger, owner: await owner() }),
    async adopt() {
      await waitFor("legacy adoption", async () => {
        await deployer.request("/adopt");
        return (await deployer.receipt()).imported === hash;
      });
      adopted = true;
    },
    report: () => waitFor("a signed terminal report", () => deployer.request<BuildReport | null>("/report"), buildTimeout),
  };
};
