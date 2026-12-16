import { parentPort, workerData } from "node:worker_threads";
import { NodeDurableRuntime, recordSecretValue, scrubSecretValues } from "@notation/core";
import { stateOrigin } from "@notation/core/config";
import { sources } from "@notation/std/stateless";
import { deploymentScope, isRejection, reconcile } from "./deploy.ts";
import { type Deployment, journal } from "./protocol.ts";

const execute = async (job: Deployment) => {
  const url = stateOrigin(process.env.FACTORY_OUTPOST_STATE_URL);
  const token = new sources.Env("outpost-state-token", { config: { key: "FACTORY_OUTPOST_STATE_TOKEN" } }).credentials.value;
  const buildsToken = process.env.CLOUDFLARE_BUILDS_TOKEN!;
  recordSecretValue(buildsToken);
  recordSecretValue(process.env.FACTORY_OUTPOST_STATE_TOKEN!);
  const scope = await deploymentScope(job.target, job.repo);
  const runtime = await NodeDurableRuntime.open({ deployment: { ...scope, state: { url, token } } });
  try {
    return await reconcile(job, { token: buildsToken, journal }, runtime);
  } finally {
    runtime.close();
  }
};

try {
  parentPort!.postMessage({ builds: await execute(workerData) });
} catch (error) {
  const message = error instanceof Error ? error.message : "Outpost deployment failed.";
  parentPort!.postMessage({ error: scrubSecretValues(message).slice(0, 1500), rejected: isRejection(error) });
}
