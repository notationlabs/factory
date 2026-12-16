import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { parseArgs } from "node:util";
import { createResourceRegistry, NodeDurableRuntime, recordSecretValue, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph } from "@notation/resource";
import { sources } from "@notation/std/stateless";
import { COMPATIBILITY_DATE } from "../../implementations/code.ts";
import { createRepo, deleteRepo, getNamespace, getRepo, repoToken } from "../../lib/deployment/artifacts.ts";
import { deploymentScope } from "../../lib/deployment/deploy.ts";
import { checkedRepo, deleteWorker, uploadPlaceholder } from "../../lib/deployment/ownership.ts";
import { outpostWorkerName, sourceHash, type Target } from "../../lib/deployment/protocol.ts";
import { gitRemote } from "../../lib/deployment/source-commit.ts";
import { ArtifactsNamespace } from "../../resources/artifacts.ts";
import {
  type Account, credentials, durableObject, live, redact, secret, testName, waitFor, waitForAuth, workerFixture,
} from "./cloudflare.ts";
import { stateModules } from "./workerd.ts";

const repo = "factory/cloudflare-e2e";
const container = "dev";

type State = {
  url: string;
  token: string;
  open(scope: { app: string; stage: string }): Promise<NodeDurableRuntime>;
};

const withState = async (account: Account, run: (state: State) => Promise<void>) => {
  const store = await workerFixture(account, testName(), true);
  const key = `FACTORY_TEST_${crypto.randomUUID().replaceAll("-", "")}`;
  const token = crypto.randomUUID();
  process.env[key] = token;
  try {
    await store.deploy(await stateModules(), {
      exports: { OutpostState: live },
      bindings: [durableObject("STATE_DO", "OutpostState"), secret("TEST_TOKEN", token)],
    });
    const url = await store.url();
    await waitForAuth(url);
    const credentials = new sources.Env("state-token", { config: { key } }).credentials.value;
    await run({
      url, token,
      async open(scope) {
        return NodeDurableRuntime.open({ deployment: { ...scope, state: { url, token: credentials } } });
      },
    });
  } finally {
    delete process.env[key];
    await store.remove();
  }
};

const withNamespace = async (account: Account, t: TestContext, run: (
  target: Target, state: State,
) => Promise<void>) => withState(account, async (state) => {
  const { accountId, token } = account;
  const scope = { app: testName(), stage: "test" };
  const name = "artifacts:outposts";
  const { resources } = await collectResourceGraph(() => {
    new ArtifactsNamespace(name, { config: { AccountId: accountId } });
  }, { scope });
  const apply = async (workflowId: "deploy" | "destroy") => {
    const runtime = await state.open(scope);
    try {
      const before = await runtime.state.get(name);
      await runHoldingDeployment({
        runtime, resources, registry: createResourceRegistry([ArtifactsNamespace]), executionId: crypto.randomUUID(),
        ...(workflowId === "destroy" ? { workflowId: "destroy" as const } : { workflowId: "deploy" as const }),
      });
      return { before, after: await runtime.state.get(name) };
    } finally {
      runtime.close();
    }
  };
  const created = await apply("deploy");
  const namespace = created.after?.params.Name;
  assert.ok(typeof namespace === "string" && namespace.startsWith(scope.app + "--"), "Missing test namespace in remote state.");
  const read = () => getNamespace(token, accountId, namespace);
  const target = {
    accountId, namespace, prefix: testName(), deployer: testName(), routerWorker: testName(), compatibilityDate: COMPATIBILITY_DATE,
  };
  t.diagnostic(`Artifacts namespace ${namespace}, Worker prefix ${target.prefix}`);
  try {
    assert.equal(created.before, undefined);
    assert.ok(await read());
    const repeated = await apply("deploy");
    assert.equal(repeated.before?.params.Name, namespace);
    assert.equal(repeated.after?.params.Name, namespace);
    const other = await state.open(await deploymentScope(target, repo));
    try {
      assert.deepEqual(await other.state.values(), []);
    } finally {
      other.close();
    }
    await run(target, state);
  } finally {
    const removed = await apply("destroy");
    assert.equal(removed.before?.params.Name, namespace);
    assert.equal(removed.after, undefined);
    await waitFor(`deletion of ${namespace}`, async () => !await read());
  }
});

const artifactsAndWorker = async (t: TestContext, account: Account) => withNamespace(account, t, async (target) => {
  const { accountId, namespace } = target;
  const { token } = account;
  const worker = await outpostWorkerName(target, repo, container);
  const read = () => getRepo(token, accountId, namespace, worker);
  assert.equal(await read(), undefined);
  const artifact = await createRepo(token, accountId, namespace, worker);
  try {
    checkedRepo(target, worker, artifact);
    const write = await repoToken(token, accountId, namespace, worker);
    recordSecretValue(write);
    const remote = () => gitRemote(artifact.remote, write);
    assert.equal(await remote().head(), null);
    for (const version of ["initial", "updated"]) {
      const files = { "worker.js": `export default { fetch() { return new Response("${version}") } }` };
      const source = { worker, container, files, executables: [], hash: await sourceHash(files, []) };
      const nonce = crypto.randomUUID();
      const timestamp = Math.floor(Date.now() / 1000);
      const prepared = await remote().prepare(source, nonce, timestamp);
      await prepared.push();
      const replay = await remote().prepare(source, nonce, timestamp);
      assert.equal(replay.commit, prepared.commit);
      assert.equal(await remote().head(), replay.commit);
    }
    const reserved = await workerFixture(account, worker);
    try {
      assert.deepEqual(await reserved.versions(), []);
      await reserved.verify();
      await uploadPlaceholder(token, target, worker, reserved.id, async (operation) => {
        assert.deepEqual(operation, { op: "pin", worker, pins: { tag: reserved.id } });
        return { hash: "" };
      });
      const versions = await reserved.versions();
      assert.equal(versions.length, 1);
      const identity = { worker, container, repoId: artifact.id, tag: crypto.randomUUID() };
      await assert.rejects(deleteWorker(token, target, repo, identity), /Worker tag or linked Artifacts repo differs/);
      await reserved.verify();
      assert.deepEqual(await reserved.versions(), versions);
    } finally {
      await reserved.remove();
    }
  } finally {
    const current = await read();
    assert.ok(current);
    checkedRepo(target, worker, current, artifact.id);
    await deleteRepo(token, accountId, namespace, worker);
    await waitFor(`deletion of ${worker}`, async () => !await read());
  }
});

if (import.meta.main) {
  const { values } = parseArgs({ options: { live: { type: "boolean" }, "env-file": { type: "string" } } });
  if (!values.live) throw new Error("Use pnpm test:cloudflare to run the live Cloudflare tests.");
  const account = credentials(values["env-file"]);
  test("Cloudflare persists Notation state, accepts repeatable Git pushes and preserves a Worker with a different ID", async (t) => {
    try {
      await artifactsAndWorker(t, account);
    } catch (error) {
      throw redact(error);
    }
  });
}
