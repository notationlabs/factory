import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { createResourceRegistry, NodeDurableRuntime, recordSecretValue, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph } from "@notation/resource";
import { sources } from "@notation/std/stateless";
import { COMPATIBILITY_DATE } from "../../implementations/code.ts";
import { createRepo, deleteRepo, getNamespace, getRepo, repoToken } from "../../lib/deployment/artifacts.ts";
import { deploymentScope, reconcile } from "../../lib/deployment/deploy.ts";
import { checkedRepo } from "../../lib/deployment/ownership.ts";
import { outpostWorkerName, sourceHash } from "../../lib/deployment/protocol.ts";
import { gitRemote } from "../../lib/deployment/source-commit.ts";
import { ArtifactsNamespace } from "../../resources/artifacts.ts";
import { OutpostWorkers } from "../../resources/outpost-workers.ts";
import { type Account, durableObject, live, redact, secret, testName, waitFor, waitForAuth, workerFixture } from "./cloudflare.ts";
import { memoryJournal } from "./journal.ts";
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

async function testResource(state: Awaited<ReturnType<typeof stateStore>>, name: string, declare: () => void) {
  const scope = { app: testName(), stage: "test" };
  const { resources } = await collectResourceGraph(declare, { scope });
  const apply = async (workflowId: "deploy" | "destroy") => {
    const runtime = await state.open(scope);
    try {
      const before = await runtime.state.get(name);
      await runHoldingDeployment({
        runtime, resources, registry: createResourceRegistry([ArtifactsNamespace, OutpostWorkers]), executionId: crypto.randomUUID(),
        ...(workflowId === "destroy" ? { workflowId: "destroy" as const } : { workflowId: "deploy" as const }),
      });
      return { before, after: await runtime.state.get(name) };
    } finally {
      runtime.close();
    }
  };
  return { scope, apply };
}

async function stage(t: TestContext, account: Account, cleanup: AsyncDisposableStack, image: () => Promise<string>) {
  const state = await stateStore(account, cleanup);
  const { accountId, token } = account;
  const name = "artifacts:outposts";
  const { scope, apply } = await testResource(state, name, () => {
    new ArtifactsNamespace(name, { config: { AccountId: accountId } });
  });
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
    account, target, state, worker, container, repo, cleanup, records, image, mock: t.mock,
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

// Only the test gateway and its disposable namespace are in scope.
export async function trackOutposts(stage: Stage, lifecycle: {
  Router: string; SyncKey: string; AccountId: string; Prefix: string; Deployer: string;
}) {
  const name = "outposts:test";
  const { apply } = await testResource(stage.state, name, () => {
    new OutpostWorkers(name, { config: { ...lifecycle, DeployId: crypto.randomUUID() } });
  });
  assert.ok((await apply("deploy")).after);
  return async () => {
    const { before, after } = await apply("destroy");
    assert.ok(before);
    assert.equal(after, undefined);
  };
}

// Let Cloudflare commit the POST, then drop the connection until this Node runtime closes.
export async function loseRepoReply(stage: Stage) {
  const { target, repo, worker, account, state } = stage;
  const { journal } = memoryJournal();
  const scope = await deploymentScope(target, repo);
  const services = { token: account.token, journal: journal.handle.bind(journal) };
  stage.cleanup.defer(async () => {
    const cleanup = await state.open(scope);
    try {
      await reconcile({ action: "destroy", repo, target, tracked: [{ worker, container }] }, services, cleanup);
    } finally {
      cleanup.close();
    }
  });
  const runtime = await state.open(scope);
  const send = globalThis.fetch;
  let created = false;
  const connection = stage.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith("https://api.cloudflare.com/")) return send(input, init);
    if (created) throw new Error("Lost repo response");
    const reply = await send(input, init);
    if (init?.method === "POST" && String(input).endsWith("/repos") && reply.ok) {
      created = true;
      throw new Error("Lost repo response");
    }
    return reply;
  });
  try {
    const source = { worker, container, files: {}, executables: [], hash: await sourceHash({}, []), router: "", publishKey: "" };
    await assert.rejects(reconcile({ action: "deploy", repo, target, sources: [source], ref: "test" }, services, runtime), /Lost repo response/);
  } finally {
    connection.mock.restore();
    runtime.close();
  }
  const original = await stage.readRepo();
  assert.ok(original);
  return original;
}

export async function artifactsRepo(stage: Stage, token = stage.account.token) {
  const { target, worker } = stage;
  const { accountId, namespace } = target;
  const read = () => getRepo(token, accountId, namespace, worker);
  assert.equal(await read(), undefined);
  const artifact = checkedRepo(target, worker, await createRepo(token, accountId, namespace, worker, "Factory test"));
  const remote = async () => {
    const write = await repoToken(token, accountId, namespace, worker);
    recordSecretValue(write);
    return gitRemote(artifact.remote, write);
  };
  return {
    id: artifact.id,
    head: async () => (await remote()).head(),
    async retry(commit: string) {
      const attempt = await (await remote()).prepare({ worker, commit }, crypto.randomUUID(), Math.floor(Date.now() / 1000));
      await attempt.push(commit);
      return attempt.commit;
    },
    async prepare(files: Record<string, string>, nonce: string, timestamp: number) {
      return (await remote()).prepare({ worker, files, executables: [] }, nonce, timestamp);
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
