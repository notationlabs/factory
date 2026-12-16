import { createServer } from "node:http";
import { NodeDurableRuntime, recordSecretValue, scrubSecretValues } from "@notation/core";
import { stateOrigin } from "@notation/core/config";
import { sources } from "@notation/std/stateless";
import { deploymentScope, reconcile } from "./deploy.ts";
import { type Deployment, journal } from "./protocol.ts";

const url = stateOrigin(process.env.FACTORY_OUTPOST_STATE_URL);
const token = new sources.Env("outpost-state-token", { config: { key: "FACTORY_OUTPOST_STATE_TOKEN" } }).credentials.value;
const buildsToken = process.env.CLOUDFLARE_BUILDS_TOKEN;
if (!buildsToken || !process.env.FACTORY_OUTPOST_STATE_TOKEN) throw new Error("Missing deployment credentials.");
recordSecretValue(buildsToken);

let busy = false;
createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/health") return response.end("ok");
  if (request.method !== "POST" || request.url !== "/deployment") return response.writeHead(404).end();
  // A disconnected caller can leave the previous workflow finishing in this process.
  if (busy) return response.writeHead(409).end("The previous deployment is still running.");
  busy = true;
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const job = JSON.parse(Buffer.concat(chunks).toString()) as Deployment;
    const scope = await deploymentScope(job.target, job.repo);
    const runtime = await NodeDurableRuntime.open({ deployment: { ...scope, state: { url, token } } });
    try {
      const builds = await reconcile(job, { token: buildsToken, journal }, runtime);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(builds));
    } finally {
      runtime.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Outpost deployment failed.";
    response.writeHead(500).end(scrubSecretValues(message).slice(0, 1500));
  } finally {
    busy = false;
  }
}).listen(8080, "0.0.0.0");
