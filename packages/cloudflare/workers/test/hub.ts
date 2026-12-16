import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { type BuildCheck, type FactoryStatus, handle } from "@notation/factory/router";
import { isRejection } from "../../lib/deployment/deploy.ts";
import type { DeploymentRequest } from "../../lib/deployment/client.ts";
import { routerStore } from "../router-store.ts";
import { memoryJournal } from "./journal.ts";
import { localOutpost, repo, target } from "./outpost.ts";
import { syncObject } from "./sync.ts";
import { importWorker } from "./worker-import.ts";

const namespace = <T>(instance: T) => ({ get: () => instance, idFromName: (name: string) => name });

/** Connect the hub's Worker classes in Node. The code host, Loader and Cloudflare endpoints are local. */
export const localHub = async (t: TestContext) => {
  const { default: Deployer, OutpostDeployment, BuildWatch } = await importWorker(() => import("../deployer.ts"));
  const { kv, env, sync, fire, alarm } = await syncObject();
  const outpost = await localOutpost(t);
  const settings = { ...target, router: "https://router.example", sleepAfter: "10m" };
  await kv.put("settings", JSON.stringify(settings));
  const secret = { get: async () => "test-root-key" };
  const config = { containers: { dev: { runtimes: [], instanceType: "basic" } } };
  const statuses: FactoryStatus[] = [];
  const checks: [string, string][] = [];
  let ref: string;
  Object.assign(env, {
    REPO_SYNC: namespace(sync), OUTPOST_SETTINGS_KEY: "settings", OUTPOST_STATE_URL: "https://state.example",
    FACTORY_ROOT_KEY: secret, CLOUDFLARE_BUILDS_TOKEN: secret, OUTPOST_STATE_TOKEN: secret, ACCOUNTS: {},
    LOADER: { get: () => ({ getEntrypoint: () => ({ fetch: () => Response.json({ ok: true, value: config }) }) }) },
    CHANNEL: {
      receive: async () => ({ status: "source", changes: [{ repo, ref }] }),
      read: async () => ({ ref, files: { "infra.ts": `// ${ref}` } }),
      writeStatus: async (_repo: string, status: FactoryStatus) => statuses.push(status),
      writeCheck: async (_repo: string, ref: string, check: BuildCheck) => checks.push([ref, check.state]),
    },
  });
  const watch = new BuildWatch({ storage: outpost.journal.storage }, env as never);
  const deployment = new OutpostDeployment({ storage: memoryJournal().journal.storage } as never, env as never);
  Object.assign(deployment, {
    startAndWaitForPorts: async () => {},
    containerFetch: async (request: Request) => {
      const { job } = await request.json() as DeploymentRequest;
      try {
        const { started } = await outpost.run(job, (operation) => watch.journal(operation));
        return Response.json(started);
      } catch (error) {
        return new Response(String(error), { status: isRejection(error) ? 422 : 500 });
      }
    },
  });
  const deployer = new Deployer({}, env as never);
  Object.assign(env, { BUILDS: namespace(watch), DEPLOYMENTS: namespace(deployment), FACTORY_DEPLOYER: deployer });
  const store = await routerStore(env);
  outpost.gateway.report = (request) => handle(request, store);
  const push = async (commit: string) => {
    ref = commit;
    const response = await handle(new Request(settings.router + "/webhook/fake/main", { method: "POST" }), store);
    assert.equal(response.status, 202);
    await fire();
  };
  return {
    outpost, statuses, checks, push, alarm, fire, config,
    poll: () => outpost.fire(watch),
    latest: () => store.deploys!.build(repo, "dev"),
    repos: () => deployer.trackedRepos(),
    claim: (uuid: string) => watch.approve({
      worker: outpost.worker, commit: outpost.cloudflare.head!, owner: outpost.watch(outpost.cloudflare.head!)!.owner!, uuid,
    }),
  };
};
