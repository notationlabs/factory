import type { RepoPattern } from "@notation/factory";
import { deriveKey, hmacHex, type OutpostConfig, type Run, type RunResult, timingSafeEqual } from "@notation/factory/router";
import { InvalidOutpost } from "@notation/factory/deployer";
import defaultDockerfile from "factory:dockerfile";
import { cloudflare } from "../lib/cloudflare-api.ts";
import { isOldJobRun, OUTPOST_HEADERS } from "./outpost-api.ts";
import outpostBundle from "./outpost.gen.ts";
import { DOCKER_BIN, imageSource, type RuntimeAccount, sourceHash, wranglerConfig } from "./outpost-source.ts";
import type { OutpostAccess } from "./shell.ts";
import { type OutpostSettings, settingsOf } from "./outpost-settings.ts";
import type { DeploymentEnv } from "./outpost-deployment.ts";
import type { ContainerSource } from "./outpost-resources.ts";
import { sha256 } from "../lib/sha256.ts";

export type OutpostsEnv = DeploymentEnv & {
  /** Each runtime's account: its secret names, and its CLI's setup. */
  ACCOUNTS: Record<string, { secrets: string[]; setup?: string }>;
  /** Each outpost secret: the env var name containers read it as, its binding, and the repos it's for. */
  OUTPOST_SECRETS?: { name: string; binding: string; allowedRepos: RepoPattern[]; jobsOnly?: boolean }[];
};

/** The name of the outpost Worker of a repo's container, which its Artifacts repo shares. */
export const outpostWorkerName = async (settings: OutpostSettings, repo: string, container: string) =>
  `${settings.prefix}-${(await sha256(`${repo.toLowerCase()}/${container}`)).slice(0, 12)}`;

const runKey = (rootKey: string, worker: string) => deriveKey(rootKey, `outpost:${worker}`);

const signed = (key: string, timestamp: string, body: string) => hmacHex(key, `${timestamp}.${body}`);

export const verifyRun = async (env: OutpostsEnv, worker: string, timestamp: string, body: string, signature: string) =>
  timingSafeEqual(await signed(await runKey(await env.FACTORY_ROOT_KEY.get(), worker), timestamp, body), signature);

/**
 * The files of a container's Artifacts repo:
 * 1. `.factory/`, as the repo has it.
 * 2. The image's files: `Dockerfile`, Factory's default, if the container
 *    names no image, and each of its runtimes' setups.
 * 3. `wrangler.json` and `outpost.js`, the outpost Worker, which Workers
 *    Builds deploys as it is.
 *
 * `reads` is the paths in `.factory/` that the image can depend on.
 */
const outpostSource = (
  settings: OutpostSettings,
  worker: string,
  repo: string,
  id: string,
  container: OutpostConfig["containers"][string],
  files: Record<string, string>,
  accounts: Record<string, RuntimeAccount>,
) => {
  const image = imageSource(container, files, accounts, defaultDockerfile);
  const source: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) source[`.factory/${path}`] = content;
  Object.assign(source, image.source);
  source["wrangler.json"] = wranglerConfig(settings, worker, repo, id, container, image);
  source["outpost.js"] = outpostBundle;
  return { source, reads: image.reads };
};

/** What each of the repo's outpost Workers is built from. Throws an `InvalidOutpost` if the hub can't build one of the containers. */
export const outpostSources = async (
  env: OutpostsEnv,
  repo: string,
  outpost: OutpostConfig,
  files: Record<string, string>,
  executables: string[] = [],
): Promise<ContainerSource[]> => {
  const settings = await settingsOf(env);
  return Promise.all(
    Object.entries(outpost.containers ?? {}).map(async ([container, config]) => {
      const worker = await outpostWorkerName(settings, repo, container);
      let built: ReturnType<typeof outpostSource>;
      try {
        built = outpostSource(settings, worker, repo, container, config, files, env.ACCOUNTS);
      } catch (error) {
        throw new InvalidOutpost(error instanceof Error ? error.message : String(error));
      }
      const sourceExecutables = [DOCKER_BIN, ...executables.map((path) => `.factory/${path}`)].sort();
      return {
        container,
        worker,
        files: built.source,
        executables: sourceExecutables,
        hash: await sourceHash(built.source, sourceExecutables, Object.keys(files), built.reads),
      };
    }),
  );
};

/** The account's workers.dev subdomain, which outpost Workers' URLs are under. */
const subdomain = async (env: OutpostsEnv, settings: OutpostSettings) => {
  const key = "workers-subdomain";
  const cached = await env.FACTORY_KV.get(key);
  if (cached) return cached;
  const { subdomain } = await cloudflare<{ subdomain: string }>(
    await env.CLOUDFLARE_BUILDS_TOKEN.get(),
    "GET",
    `/accounts/${settings.accountId}/workers/subdomain`,
  );
  await env.FACTORY_KV.put(key, subdomain);
  return subdomain;
};

/** How the deployer reaches the outpost Worker of a repo's container, for requests other than runs. */
export const outpostAccess = async (env: OutpostsEnv, repo: string, container: string): Promise<OutpostAccess> => {
  const settings = await settingsOf(env);
  const worker = await outpostWorkerName(settings, repo, container);
  return {
    accountId: settings.accountId,
    worker,
    url: `https://${worker}.${await subdomain(env, settings)}.workers.dev`,
    rootKey: await env.FACTORY_ROOT_KEY.get(),
  };
};

/**
 * Posts `run` to the outpost Worker of its repo's container, signed with
 * the Worker's key. Resolves to "building" while the Worker is a
 * placeholder or its config lacks the requested runtime, and to "outdated"
 * if it's too old for the job's run. Throws for any other failure, which the
 * router doesn't retry, since the Worker may already have queued the run.
 */
export const postRun = async (env: OutpostsEnv, run: Run): Promise<RunResult> => {
  const settings = await settingsOf(env);
  const worker = await outpostWorkerName(settings, run.repo, run.container);
  const body = JSON.stringify(run);
  const timestamp = String(Date.now());
  const signature = await signed(await runKey(await env.FACTORY_ROOT_KEY.get(), worker), timestamp, body);
  // A Worker from before 0.15 doesn't have the path /jobs, since its runner doesn't understand the run.
  const path = run.job && !isOldJobRun(run) ? "jobs" : "runs";
  const url = `https://${worker}.${await subdomain(env, settings)}.workers.dev/${path}`;
  let response: Response;
  let text: string;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", [OUTPOST_HEADERS.timestamp]: timestamp, [OUTPOST_HEADERS.signature]: signature },
      body,
    });
    text = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`The container \`${run.container}\`'s Worker ${worker} didn't answer: ${reason}`);
  }
  if (response.status === 503 && text === "building") return "building";
  if (path === "jobs" && response.status === 404) return "outdated";
  if (!response.ok) {
    throw new Error(`The container \`${run.container}\`'s Worker ${worker} refused the run with status ${response.status}: ${text.slice(0, 500)}`);
  }
  return "queued";
};
