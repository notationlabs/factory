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
import { outpostWorkerName, sourceHash, type Receipt, type Target } from "../../lib/deployment/protocol.ts";
import { gitRemote } from "../../lib/deployment/source-commit.ts";
import { ArtifactsNamespace } from "../../resources/artifacts.ts";
import {
  type Account, credentials, durableObject, live, redact, secret, testName, waitFor, waitForAuth, workerFixture,
} from "./cloudflare.ts";
import { checkBuildsAccess, workersBuild } from "./builds.ts";
import { startDeployer } from "./container.ts";
import { withImage } from "./image.ts";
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
        // A new Worker can answer HTTP before its first Durable Object accepts WebSockets.
        return waitFor("the authenticated state connection", async () => {
          try {
            return await NodeDurableRuntime.open({ deployment: { ...scope, state: { url, token: credentials } } });
          } catch (error) {
            if (error instanceof Error && error.message.startsWith("Could not connect to the runtime object")) return false;
            throw error;
          }
        });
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

const interruptedDeployment = async (t: TestContext, account: Account) => withImage(account, async (image) => {
  await withNamespace(account, t, async (target, state) => {
    await using cleanup = new AsyncDisposableStack();
    const { worker, request } = await startDeployer(cleanup, account, target, state, image, repo);
    const { accountId, namespace } = target;
    const read = () => getRepo(account.token, accountId, namespace, worker);
    const receipt = () => request<Receipt>("/receipt");
    const records = async () => {
      const runtime = await state.open(await deploymentScope(target, repo));
      try {
        return await runtime.state.values();
      } finally {
        runtime.close();
      }
    };
    assert.equal(await read(), undefined);
    assert.deepEqual(await records(), []);
    try {
      let id: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(request("/apply"), /BuildWatch refused pin with status 503/);
        const saved = await receipt();
        assert.equal(saved.creating, "worker");
        assert.ok(saved.pins?.repoId);
        const artifact = await read();
        assert.ok(artifact);
        checkedRepo(target, worker, artifact, saved.pins.repoId);
        if (id) assert.equal(artifact.id, id);
        id = artifact.id;
        const graph = await records();
        assert.equal(graph.find((r) => r.id === `artifact:${worker}`)?.output.RepoId, id);
        const serialized = JSON.stringify(graph);
        assert.ok(!serialized.includes(account.token) && !serialized.includes(state.token));
        if (attempt === 0) {
          const stranger = await workerFixture(account, worker);
          try {
            await assert.rejects(request("/remove"), /Verify the reserved Worker ID and empty repo before repair/);
            await stranger.verify();
            assert.deepEqual(await stranger.versions(), []);
            assert.equal((await read())?.id, id);
            assert.deepEqual(await receipt(), saved);
            assert.deepEqual(await records(), graph);
          } finally {
            await stranger.remove();
          }
        }
      }
      // A corrected sync can drop the interrupted container while keeping the repo managed.
      assert.deepEqual(await request("/clear"), []);
      assert.deepEqual(await request("/repos"), [repo]);
      await waitFor("the interrupted repo to disappear", async () => !await read());
      assert.deepEqual(await receipt(), { hash: "" });
      assert.deepEqual(await records(), []);
    } catch (error) {
      t.diagnostic(redact(error).message);
      throw error;
    } finally {
      await request("/remove");
    }
    assert.deepEqual(await request("/repos"), []);
    assert.deepEqual(await records(), []);
  });
});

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
  const run = (name: string, scenario: typeof artifactsAndWorker) => test(name, async (t) => {
    try {
      await scenario(t, account);
    } catch (error) {
      throw redact(error);
    }
  });
  run("Cloudflare persists Notation state, accepts repeatable Git pushes and preserves a Worker with a different ID", artifactsAndWorker);
  if (values.container) run("The private Node Container refuses an unowned Worker and recovers the interrupted repo", interruptedDeployment);
  if (userToken) run("Adoption preserves the placeholder and a retried handoff produces one build and a signed report", async (t, account) => {
    await withImage(account, (image) => withNamespace(account, t, (target, state) =>
      workersBuild(account, target, state, image, repo, userToken)));
  });
}
