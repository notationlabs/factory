import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { createResourceRegistry, NodeDurableRuntime, recordSecretValue, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph } from "@notation/resource";
import { sources } from "@notation/std/stateless";
import { COMPATIBILITY_DATE } from "../../implementations/code.ts";
import { createRepo, deleteRepo, getNamespace, getRepo, repoToken } from "../../lib/deployment/artifacts.ts";
import { deploymentScope } from "../../lib/deployment/deploy.ts";
import { checkedRepo } from "../../lib/deployment/ownership.ts";
import { outpostWorkerName, sourceHash } from "../../lib/deployment/protocol.ts";
import { gitRemote } from "../../lib/deployment/source-commit.ts";
import { ArtifactsNamespace } from "../../resources/artifacts.ts";
import { type Account, durableObject, live, redact, secret, testName, waitFor, waitForAuth, workerFixture } from "./cloudflare.ts";
import { deployerImage } from "./image.ts";
import { stateModules } from "./workerd.ts";

const repo = "factory/cloudflare-e2e";
const container = "dev";

async function stateStore(account: Account, cleanup: AsyncDisposableStack) {
  const store = await workerFixture(account, testName(), true);
  const key = `FACTORY_TEST_${crypto.randomUUID().replaceAll("-", "")}`;
  const token = crypto.randomUUID();
  process.env[key] = token;
  cleanup.defer(store.remove);
  cleanup.defer(() => { delete process.env[key]; });
  await store.deploy(await stateModules(), {
    exports: { OutpostState: live },
    bindings: [durableObject("STATE_DO", "OutpostState"), secret("TEST_TOKEN", token)],
  });
  const url = await store.url();
  await waitForAuth(url);
  const credentials = new sources.Env("state-token", { config: { key } }).credentials.value;
  const open = async (scope: { app: string; stage: string }) => {
    // A new Worker can answer HTTP before its first Durable Object accepts WebSockets.
    return waitFor("the authenticated state connection", async () => {
      try {
        return await NodeDurableRuntime.open({ deployment: { ...scope, state: { url, token: credentials } } });
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Could not connect to the runtime object")) return false;
        throw error;
      }
    });
  };
  return { url, token, open };
}

async function stage(t: TestContext, account: Account, cleanup: AsyncDisposableStack, image: () => Promise<string>) {
  const state = await stateStore(account, cleanup);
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
  cleanup.defer(async () => {
    const removed = await apply("destroy");
    assert.equal(removed.before?.params.Name, namespace);
    assert.equal(removed.after, undefined);
    await waitFor(`deletion of ${namespace}`, async () => !await read());
  });
  const worker = await outpostWorkerName(target, repo, container);
  const records = async () => {
    const runtime = await state.open(await deploymentScope(target, repo));
    try {
      return await runtime.state.values();
    } finally {
      runtime.close();
    }
  };
  return {
    account, target, state, worker, container, repo, cleanup, records, image,
    created, namespace: read, redeploy: () => apply("deploy"),
    readRepo: () => getRepo(token, accountId, namespace, worker),
  };
}

export type Stage = Awaited<ReturnType<typeof stage>>;

// The tests share only the immutable Docker image. Each gets a fresh store, namespace and Worker prefix.
export function cloudflareTests(account: Account) {
  const suite = new AsyncDisposableStack();
  after(() => suite.disposeAsync().catch((error) => { throw redact(error); }));
  let built: Promise<string> | undefined;
  const image = () => built ??= deployerImage(account, suite);

  return (name: string, run: (stage: Stage) => Promise<void>) => test(name, async (t) => {
    try {
      await using cleanup = new AsyncDisposableStack();
      await run(await stage(t, account, cleanup, image));
    } catch (error) {
      throw redact(error);
    }
  });
}

export async function artifactsRepo(stage: Stage, token = stage.account.token) {
  const { target, worker } = stage;
  const { accountId, namespace } = target;
  const read = () => getRepo(token, accountId, namespace, worker);
  assert.equal(await read(), undefined);
  const artifact = checkedRepo(target, worker, await createRepo(token, accountId, namespace, worker));
  const remote = async () => {
    const write = await repoToken(token, accountId, namespace, worker);
    recordSecretValue(write);
    return gitRemote(artifact.remote, write);
  };
  return {
    id: artifact.id,
    head: async () => (await remote()).head(),
    async prepare(files: Record<string, string>, nonce: string, timestamp: number) {
      const hash = await sourceHash(files, []);
      return (await remote()).prepare({ worker, container, hash, files, executables: [] }, nonce, timestamp);
    },
    async remove() {
      const current = await read();
      assert.ok(current);
      checkedRepo(target, worker, current, artifact.id);
      await deleteRepo(token, accountId, namespace, worker);
      await waitFor(`deletion of ${worker}`, async () => !await read());
    },
  };
}
