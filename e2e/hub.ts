import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ContainerBuild, FactoryStatus } from "@notation/factory/router";
import { cloudflare, cloudflareOrNone } from "../packages/cloudflare/lib/cloudflare-api.ts";
import { type Commit, REPO } from "./commits.ts";

const variable = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`The end-to-end tests need ${name}.`);
  return value;
};

const accountId = variable("CLOUDFLARE_ACCOUNT_ID");
const token = variable("CLOUDFLARE_API_TOKEN");
const buildsToken = variable("CLOUDFLARE_BUILDS_TOKEN");

/** Every resource of the run has this stage in its name. Set `E2E_STAGE` to use the hub of a run that was cut off. */
export const stage = process.env.E2E_STAGE ?? randomBytes(4).toString("hex");
const stateStore = `factory-e2e-${stage}-state`;

// The secrets come from the stage, so that a later run can delete this run's hub.
const secret = (name: string) => createHash("sha256").update(`${name}:${stage}:${token}`).digest("hex");
const webhookKey = secret("webhook");

const account = `/accounts/${accountId}`;
const get = <T>(path: string) => cloudflare<T>(token, "GET", `${account}${path}`);

const notation = (command: string, env: Record<string, string> = {}) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn("bun", ["x", "--bun", "notation", command, "--stage", stage], {
      cwd: import.meta.dirname,
      env: { ...process.env, E2E_STATE_STORE: stateStore, NOTATION_STATE_TOKEN: secret("state"), E2E_WEBHOOK_KEY: webhookKey, ...env },
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`notation ${command} exited with ${code}.`))));
  });

export const waitFor = async <T>(what: string, minutes: number, check: () => Promise<T | undefined | false>) => {
  const deadline = Date.now() + minutes * 60_000;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Gave up waiting for ${what} after ${minutes} minutes.`);
    await delay(5000);
  }
};

/** The names of everything on the account that belongs to this run, by kind. */
export const resources = async () => {
  const [scripts, namespaces, applications, artifacts, { buckets }] = await Promise.all([
    get<{ id: string }[]>("/workers/scripts"),
    get<{ title: string }[]>("/storage/kv/namespaces?per_page=1000"),
    get<{ name: string }[]>("/containers/applications"),
    get<{ namespace: string }[]>("/artifacts/namespaces"),
    get<{ buckets: { name: string }[] }>("/r2/buckets?per_page=1000"),
  ]);
  const own = (names: string[]) => names.filter((name) => name.includes(stage)).sort();
  return {
    workers: own(scripts.map(({ id }) => id)),
    kv: own(namespaces.map(({ title }) => title)),
    applications: own(applications.map(({ name }) => name)),
    artifacts: own(artifacts.map(({ namespace }) => namespace)),
    buckets: own(buckets.map(({ name }) => name)),
  };
};

/** The names of the run's outpost Workers. */
export const outposts = async () => (await resources()).workers.filter((name) => name.includes("outpost"));

/** Starts a hub on the account. */
export const startHub = async () => {
  await notation("deploy");
  const namespaces = await get<{ id: string; title: string }[]>("/storage/kv/namespaces?per_page=1000");
  const kv = namespaces.find(({ title }) => title.includes(stage))!.id;
  const read = async <T>(key: string) => {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4${account}/storage/kv/namespaces/${kv}/values/${encodeURIComponent(key)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`KV answered ${response.status} for ${key}.`);
    return (await response.json()) as T;
  };
  const { router } = (await read<{ router: string }>("outpost-settings/deployer"))!;
  return {
    /** Sends the webhook of a push of `commit`. */
    push: async (commit: Commit) => {
      const response = await fetch(`${router}/webhook/e2e/main`, {
        method: "POST",
        headers: { "x-webhook-key": webhookKey },
        body: JSON.stringify({ repo: REPO, ref: commit }),
      });
      if (response.status !== 202) throw new Error(`The router answered ${response.status}: ${await response.text()}`);
    },
    /** Waits for the deploy of `commit` to end. */
    deployed: (commit: Commit) =>
      waitFor(`the deploy of ${commit}`, 10, async () => {
        const status = (await read<{ status: FactoryStatus }>(`deploys/${REPO}`))?.status;
        return status?.ref === commit && status;
      }),
    /** Waits for the container's build from `commit` to end. */
    built: (container: string, commit: Commit) =>
      waitFor(`the build of ${container} from ${commit}`, 25, async () => {
        const build = await read<ContainerBuild>(`builds/${REPO}/${container}`);
        return build?.ref === commit && !["queued", "in_progress"].includes(build.state) && build;
      }),
  };
};

/** The end of the log of the build that `build.url` links to. */
export const buildLog = async (build: ContainerBuild) => {
  const uuid = build.url?.split("/").at(-1);
  if (!uuid) return "The build has no log.";
  const { lines } = await cloudflare<{ lines: [number, string][] }>(buildsToken, "GET", `${account}/builds/builds/${uuid}/logs`);
  return lines.slice(-40).map(([, line]) => line).join("\n");
};

/** The image that the container application of the outpost Worker `worker` runs. */
export const image = async (worker: string) => {
  const name = worker.replace(/-{2,}/g, "-");
  const applications = await get<{ name: string; configuration: { image: string } }[]>("/containers/applications");
  return applications.find((application) => application.name.startsWith(name))?.configuration.image;
};

/** Deletes an outpost Worker as a person would in the dashboard. */
export const deleteWorker = (worker: string) => cloudflare(token, "DELETE", `${account}/workers/scripts/${worker}?force=true`);

/** Deletes the hub, and its state store, which Notation leaves in place. */
export const stopHub = async () => {
  const { subdomain } = await get<{ subdomain: string }>("/workers/subdomain");
  await notation("destroy", { E2E_STATE_URL: `https://${stateStore}.${subdomain}.workers.dev` });
  await cloudflareOrNone(token, "DELETE", `${account}/workers/scripts/${stateStore}?force=true`);
};
