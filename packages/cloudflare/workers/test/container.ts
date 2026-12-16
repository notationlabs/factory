import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cloudflare, CloudflareApiError, cloudflareOrNone } from "../../lib/deployment/cloudflare-api.ts";
import { outpostWorkerName, type Target } from "../../lib/deployment/protocol.ts";
import { type Account, durableObject, live, secret, testName, waitFor, waitForAuth, workerFixture } from "./cloudflare.ts";
import { deployerCode } from "./workerd.ts";

type Application = { id: string; name: string; durable_objects: { namespace_id: string }; configuration: { image: string } };

const application = async (cleanup: AsyncDisposableStack, { accountId, token }: Account, namespace: string, image: string) => {
  const path = `/accounts/${accountId}/containers/applications`;
  const name = testName();
  let id = "";
  // Cloudflare can take a few seconds to make a new Durable Object namespace available to Containers.
  await waitFor("Container namespace", async () => {
    try {
      const created = await cloudflare<Application>(token, "POST", path, {
        name, scheduling_policy: "default", instances: 0, max_instances: 1,
        durable_objects: { namespace_id: namespace }, configuration: { image, instance_type: "basic" },
      });
      assert.equal(created.name, name);
      assert.match(created.id, /^[a-f0-9-]{32,36}$/);
      id = created.id;
      return true;
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 400 && error.message.includes("1606 ")) return false;
      throw error;
    }
  });
  const read = () => cloudflareOrNone<Application>(token, "GET", `${path}/${id}`);
  const verify = async () => {
    const app = await read();
    if (!app) return false;
    assert.equal(app.id, id);
    assert.equal(app.name, name);
    assert.equal(app.durable_objects.namespace_id, namespace);
    assert.equal(app.configuration.image, image);
    return true;
  };
  cleanup.defer(async () => {
    await waitFor("Container identity", verify);
    await cloudflare(token, "DELETE", `${path}/${id}`);
    await waitFor(`deletion of ${name}`, async () => !await read());
  });
  await waitFor("Container application", verify);
};

const fixture = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const text = (name: string, text: string) => ({ type: "plain_text", name, text });

export const startDeployer = async (
  cleanup: AsyncDisposableStack, account: Account, target: Target, state: { token: string; url: string }, image: string, repo: string,
) => {
  const { accountId, token } = account;
  const worker = await outpostWorkerName(target, repo, "dev");
  const control = crypto.randomUUID();
  const title = testName();
  const kv = `/accounts/${accountId}/storage/kv/namespaces`;
  const created = await cloudflare<{ id: string; title: string }>(token, "POST", kv, { title });
  assert.equal(created.title, title);
  assert.match(created.id, /^[a-f0-9]{32}$/);
  const path = `${kv}/${created.id}`;
  cleanup.defer(async () => {
    const current = await cloudflare<typeof created>(token, "GET", path);
    assert.equal(current.id, created.id);
    assert.equal(current.title, title);
    await cloudflare(token, "DELETE", path);
    await waitFor(`deletion of ${title}`, async () => !await cloudflareOrNone(token, "GET", path));
  });

  const deployer = await workerFixture(account, target.deployer);
  cleanup.defer(deployer.remove);
  const version = await deployer.deploy({ "entry.mjs": fixture("./deployment.mjs"), "deployer.mjs": await deployerCode() }, {
    exports: { OutpostDeployment: live, BuildWatch: live },
    containers: [{ class_name: "OutpostDeployment" }],
    bindings: [
      durableObject("DEPLOYMENTS", "OutpostDeployment"), durableObject("BUILDS", "BuildWatch"),
      { type: "kv_namespace", name: "FACTORY_KV", namespace_id: created.id },
      { type: "json", name: "ACCOUNTS", json: {} },
      text("OUTPOST_SETTINGS_KEY", "settings"), text("OUTPOST_STATE_URL", state.url), text("REPO", repo), text("WORKER", worker),
      secret("STATE_TOKEN", state.token), secret("CONTROL", control), secret("BUILDS_TOKEN", token),
    ],
  });
  const serving = await cloudflare<{ resources: { bindings: { name: string; namespace_id?: string }[] } }>(
    token, "GET", `/accounts/${accountId}/workers/scripts/${deployer.name}/versions/${version.id}`,
  );
  const namespace = serving.resources.bindings.find((b) => b.name === "DEPLOYMENTS")?.namespace_id;
  assert.ok(namespace);
  await application(cleanup, account, namespace, image);
  const gateway = await workerFixture(account, target.routerWorker, true);
  cleanup.defer(gateway.remove);
  const url = await gateway.url();
  await cloudflare(token, "PUT", `${path}/values/settings`, { ...target, router: url, sleepAfter: "30s", maxInstances: 1 });
  await gateway.deploy({ "entry.mjs": fixture("./gateway.mjs") }, {
    bindings: [secret("CONTROL", control), { type: "service", name: "DEPLOYER", service: deployer.name }],
  });
  await waitForAuth(url);
  const send = (path: string) => fetch(url + path, {
    method: "POST", headers: { authorization: `Bearer ${control}` }, redirect: "error", signal: AbortSignal.timeout(300_000),
  });
  const request = async <T>(path: string) => {
    const response = await send(path);
    if (!response.ok) throw new Error(`${path} failed (${response.status}) ${(await response.text()).slice(0, 1500)}`);
    return await response.json() as T;
  };
  await waitFor("KV settings", () => request<boolean>("/ready"));
  assert.equal((await send("/private")).status, 404);
  return { worker, request };
};
