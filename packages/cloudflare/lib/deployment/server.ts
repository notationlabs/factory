import { createServer } from "node:http";
import { Worker } from "node:worker_threads";
import { deploymentTimeout, type DeploymentRequest } from "./client.ts";
import type { WatchedBuild } from "./protocol.ts";

type Result = { builds: WatchedBuild[] } | { error: string; rejected: boolean };

export const deploymentServer = (timeout = deploymentTimeout, entry = new URL("./execute.ts", import.meta.url)) => {
  let busy = false;
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/health") return response.end("ok");
    if (request.method !== "POST" || request.url !== "/deployment") return response.writeHead(404).end();
    if (busy) return response.writeHead(409).end("The previous deployment is still running.");
    busy = true;
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
      if (!request.complete) request.destroy();
    }, timeout);
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const { job, url, stateToken, buildsToken } = JSON.parse(Buffer.concat(chunks).toString()) as DeploymentRequest;
      if (!url || !stateToken || !buildsToken) return response.writeHead(400).end("Missing deployment credentials.");
      // Git and the state connection can't both take an AbortSignal. Stop the whole job before admitting another.
      const worker = new Worker(entry, {
        workerData: job,
        env: {
          ...process.env,
          FACTORY_OUTPOST_STATE_URL: url,
          FACTORY_OUTPOST_STATE_TOKEN: stateToken,
          CLOUDFLARE_BUILDS_TOKEN: buildsToken,
        },
      });
      const result = await new Promise<Result>((resolve, reject) => {
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(new Error("Deployment exited without a result.")));
        deadline.signal.addEventListener("abort", reject, { once: true });
      }).finally(() => worker.terminate());
      if ("error" in result) return response.writeHead(result.rejected ? 422 : 500).end(result.error);
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(result.builds));
    } catch {
      // Parse errors can quote the private request body.
      if (deadline.signal.aborted) return response.writeHead(504).end("Outpost deployment timed out.");
      response.writeHead(500).end("Outpost deployment failed.");
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  });
};

if (import.meta.main) deploymentServer().listen(8080, "0.0.0.0");
