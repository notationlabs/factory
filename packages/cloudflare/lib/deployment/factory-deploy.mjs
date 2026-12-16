import { execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";

const {
  FACTORY_PUBLISH_KEY: key, FACTORY_ROUTER: router, FACTORY_WORKER: worker,
  WORKERS_CI_COMMIT_SHA: commit, WORKERS_CI_BUILD_UUID: uuid,
} = process.env;
delete process.env.FACTORY_PUBLISH_KEY;
const owner = process.argv[2];
const url = new URL("/_factory/publish", router);
if (url.protocol !== "https:" || !worker || !key || !commit || !uuid || !owner) throw new Error("Missing Factory build settings.");

async function approve() {
  // The automatic build can reach the router before the deployer has acknowledged the push.
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await fetch(url, {
      method: "POST",
      headers: { authorization: "Bearer " + key, "content-type": "application/json" },
      body: JSON.stringify({ worker, owner, commit, uuid }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    }).catch(() => undefined);
    if (response?.ok) {
      const tag = await response.text();
      if (/^[0-9a-f]{24}$/.test(tag)) return tag;
      break;
    }
    if (response && response.status < 500 && response.status !== 425) break;
    await wait(5000);
  }
  throw new Error("Factory did not authorize this build to publish.");
}

execFileSync("npx", ["wrangler", "deploy", "--tag", await approve()], { stdio: "inherit" });
