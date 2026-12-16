import { type Deployment, DeploymentRejected, type WatchedBuild } from "./protocol.ts";

export const deploymentTimeout = 240_000;
export type DeploymentRequest = { job: Deployment; url: string; stateToken: string; buildsToken: string };

export const sendDeployment = async (
  job: Deployment,
  credentials: () => Promise<Omit<DeploymentRequest, "job">>,
  send: (request: Request) => Promise<Response>,
) => {
  // Allow for the busy retries and the final response without restarting the deadline on each attempt.
  const signal = AbortSignal.timeout(deploymentTimeout + 45_000);
  for (let delay = 500; ; delay *= 2) {
    signal.throwIfAborted();
    const response = await send(new Request("http://deployer/deployment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ job, ...(await credentials()) }),
      signal,
    }));
    const body = await response.text();
    // Only a busy response guarantees that Node didn't start this job.
    if (response.status === 409 && delay <= 16_000) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (!response.ok) {
      const message = `Outpost ${job.action} failed for ${job.repo}. ${body.slice(0, 1500)}`;
      if (response.status === 422) throw new DeploymentRejected(message);
      throw new Error(message);
    }
    return JSON.parse(body) as WatchedBuild[];
  }
};
