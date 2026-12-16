import { parentPort, workerData } from "node:worker_threads";

const version = workerData.repo;
if (version === "stalled") await fetch(process.env.FACTORY_OUTPOST_STATE_URL);

const fresh = process.env.CLOUDFLARE_BUILDS_TOKEN === "build-" + version &&
  process.env.FACTORY_OUTPOST_STATE_TOKEN === "state-" + version &&
  !("stateToken" in workerData || "buildsToken" in workerData);
parentPort.postMessage(fresh ? { builds: [] } : { error: "stale credentials" });
