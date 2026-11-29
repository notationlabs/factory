import type { RepoPattern } from "@notation/factory";
import { deriveKey, hmacHex, type OutpostConfig, type Run, type RunResult, timingSafeEqual } from "@notation/factory/router";
import git from "isomorphic-git";
import http from "isomorphic-git/http/web";
import * as v from "valibot";
import defaultDockerfile from "factory:dockerfile";
import { deleteRepo, ensureRepo, repoToken } from "../lib/artifacts.ts";
import { cloudflare, cloudflareOrNone } from "../lib/cloudflare-api.ts";
import { deleteOutpostWorker } from "../lib/outpost-workers.ts";
import type { StartedBuild } from "./build-watch.ts";
import { CONTAINER_CLASS, OUTPOST_HEADERS } from "./outpost-api.ts";
import outpostBundle from "./outpost.gen.ts";
import { imageSource, instanceType, type RuntimeAccount, sshConfig } from "./outpost-source.ts";
import type { OutpostAccess } from "./shell.ts";
import { commitSource } from "./source-commit.ts";
import { type OutpostSettings, OutpostSettingsSchema } from "./outpost-settings.ts";
import type { KVNamespace, SecretsStoreSecret } from "./types.ts";

export type OutpostsEnv = {
  FACTORY_KV: KVNamespace;
  FACTORY_ROOT_KEY: SecretsStoreSecret;
  /** A user API token, since the Workers Builds API refuses account tokens. */
  CLOUDFLARE_BUILDS_TOKEN: SecretsStoreSecret;
  /** The KV key of the outpost settings. */
  OUTPOST_SETTINGS_KEY: string;
  /** Each runtime's account: its secret names, and its CLI's setup. */
  ACCOUNTS: Record<string, { secrets: string[]; setup?: string }>;
  /** Each outpost secret: the env var name containers read it as, its binding, and the repos it's for. */
  OUTPOST_SECRETS?: { name: string; binding: string; allowedRepos: RepoPattern[] }[];
};

export const settingsOf = async (env: OutpostsEnv): Promise<OutpostSettings> => {
  const settings = await env.FACTORY_KV.get(env.OUTPOST_SETTINGS_KEY, "json");
  if (!settings) throw new Error(`The deployer has no outpost settings in KV ${env.OUTPOST_SETTINGS_KEY}. Run \`factory infra up\`.`);
  return v.parse(OutpostSettingsSchema, settings);
};

const encoder = new TextEncoder();

const sha256 = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

/** The name of the outpost Worker of a repo's container, which its Artifacts repo shares. */
export const outpostWorkerName = async (settings: OutpostSettings, repo: string, container: string) =>
  `${settings.prefix}-${(await sha256(`${repo.toLowerCase()}/${container}`)).slice(0, 12)}`;

/** The KV key of the names of a repo's outpost Workers, by container id. */
const workersKey = (repo: string) => `outpost-workers/${repo.toLowerCase()}`;

/** The KV key of the hash of the source that an outpost Worker was last built from. */
export const sourceKey = (worker: string) => `outpost-source/${worker}`;

const runKey = (rootKey: string, worker: string) => deriveKey(rootKey, `outpost:${worker}`);

const signed = (key: string, timestamp: string, body: string) => hmacHex(key, `${timestamp}.${body}`);

export const verifyRun = async (env: OutpostsEnv, worker: string, timestamp: string, body: string, signature: string) =>
  timingSafeEqual(await signed(await runKey(await env.FACTORY_ROOT_KEY.get(), worker), timestamp, body), signature);

/** The answer of a placeholder outpost Worker, which stands until its first build deploys. */
const PLACEHOLDER = `export default { fetch: () => new Response("building", { status: 503 }) };`;

/**
 * The files of a container's Artifacts repo:
 * 1. `.factory/`, as the repo has it.
 * 2. The image's files: `Dockerfile`, Factory's default, if the container
 *    names no image, and each of its runtimes' setups.
 * 3. `wrangler.json` and `outpost.js`, the outpost Worker, which Workers
 *    Builds deploys as it is.
 */
const outpostSource = (
  settings: OutpostSettings,
  worker: string,
  container: OutpostConfig["containers"][string],
  files: Record<string, string>,
  accounts: Record<string, RuntimeAccount>,
) => {
  const image = imageSource(container, files, accounts, defaultDockerfile);
  const source: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) source[`.factory/${path}`] = content;
  Object.assign(source, image.source);
  const config = {
    name: worker,
    main: "outpost.js",
    no_bundle: true,
    compatibility_date: settings.compatibilityDate,
    // Cloudflare refuses a Worker's fetch of another workers.dev URL on the
    // same account without it, and containers reply through the router's.
    compatibility_flags: ["global_fetch_strictly_public"],
    workers_dev: true,
    // Cloudflare refuses preview URLs for a Worker name over 54 characters.
    preview_urls: false,
    observability: { enabled: true },
    containers: [
      {
        // Wrangler names the application `<worker>-<class>`, and Cloudflare
        // refuses a name with `--`, which Notation's generated names have.
        name: worker.replace(/-{2,}/g, "-"),
        class_name: CONTAINER_CLASS,
        image: image.image,
        image_build_context: image.context,
        max_instances: settings.maxInstances,
        instance_type: instanceType(container),
        ...(settings.regions && { constraints: { regions: settings.regions } }),
        ...sshConfig(settings.authorizedKeys),
      },
    ],
    durable_objects: { bindings: [{ name: "OUTPOSTS", class_name: CONTAINER_CLASS }] },
    migrations: [{ tag: "v1", new_sqlite_classes: [CONTAINER_CLASS] }],
    services: [{ binding: "DEPLOYER", service: settings.deployer }],
    vars: { WORKER_NAME: worker, SLEEP_AFTER: settings.sleepAfter, MAX_INSTANCES: String(settings.maxInstances) },
  };
  source["wrangler.json"] = `${JSON.stringify(config, null, 2)}\n`;
  source["outpost.js"] = outpostBundle;
  return source;
};

/** Commits `files` as a root commit, force-pushes it to `main` of `remote`, and returns the commit. */
const pushSource = async (
  remote: string,
  token: string,
  files: Record<string, string>,
  executables: string[],
  message: string,
) => {
  const { fs, dir, commit } = await commitSource(files, executables, message);
  const result = await git.push({
    fs,
    http,
    dir,
    url: remote,
    ref: "main",
    force: true,
    headers: { authorization: `Bearer ${token}` },
  });
  if (!result.ok) throw new Error(`The push to the outpost's Artifacts repo failed: ${result.error ?? "no reason given"}`);
  return commit;
};

/** The build token that Workers Builds deploys with: the builds token, which this registers once. */
const buildToken = async (token: string, accountId: string, kv: KVNamespace) => {
  const { id } = await cloudflare<{ id: string }>(token, "GET", "/user/tokens/verify");
  const key = `build-token/${id}`;
  const cached = await kv.get(key);
  if (cached) return cached;
  const tokens = await cloudflare<{ build_token_uuid: string; cloudflare_token_id: string }[]>(
    token,
    "GET",
    `/accounts/${accountId}/builds/tokens`,
  );
  const uuid =
    tokens.find((t) => t.cloudflare_token_id === id)?.build_token_uuid ??
    (
      await cloudflare<{ build_token_uuid: string }>(token, "POST", `/accounts/${accountId}/builds/tokens`, {
        build_token_name: "notation-factory-deployer",
        build_token_secret: token,
        cloudflare_token_id: id,
      })
    ).build_token_uuid;
  await kv.put(key, uuid);
  return uuid;
};

/** The tag of the Worker `worker`, which this uploads as a placeholder if it doesn't exist. */
const ensureWorker = async (token: string, settings: OutpostSettings, worker: string) => {
  const path = `/accounts/${settings.accountId}/workers/services/${worker}`;
  const found = await cloudflareOrNone<{ default_environment: { script: { tag: string } } }>(token, "GET", path);
  if (found) return found.default_environment.script.tag;
  const form = new FormData();
  form.append(
    "metadata",
    new Blob([JSON.stringify({ main_module: "placeholder.js", compatibility_date: settings.compatibilityDate })], {
      type: "application/json",
    }),
  );
  form.append("placeholder.js", new Blob([PLACEHOLDER], { type: "application/javascript+module" }), "placeholder.js");
  const uploaded = await cloudflare<{ tag: string }>(
    token,
    "PUT",
    `/accounts/${settings.accountId}/workers/scripts/${worker}`,
    form,
  );
  return uploaded.tag;
};

/**
 * Creates the build config of the Worker `tag` from its Artifacts repo, and
 * starts its first build, if it has no config. Resolves to the uuid of the
 * build it started.
 */
const build = async (
  token: string,
  settings: OutpostSettings,
  worker: string,
  tag: string,
  repo: { id: string },
  buildTokenUuid: string,
) => {
  const base = `/accounts/${settings.accountId}/builds`;
  const triggers = await cloudflare<{ trigger_uuid: string }[]>(token, "GET", `${base}/workers/${tag}/triggers`);
  // A push to a repo with a build config starts a build by itself.
  if (triggers.length > 0) return undefined;
  const build = { build_command: "", deploy_command: "npx wrangler deploy", build_token_uuid: buildTokenUuid, root_directory: "/" };
  await cloudflare(token, "POST", `${base}/workers`, {
    script_tag: tag,
    previews_enabled: false,
    previews_base_config: build,
    production_settings: build,
    git_repository: {
      provider_type: "cloudflare_artifacts",
      provider_account_id: settings.namespace,
      provider_account_name: settings.namespace,
      repo_id: repo.id,
      repo_name: worker,
      branch: "main",
    },
  });
  const [trigger] = await cloudflare<{ trigger_uuid: string }[]>(token, "GET", `${base}/workers/${tag}/triggers`);
  if (!trigger) throw new Error(`Workers Builds has no build trigger for ${worker}.`);
  const started = await cloudflare<{ build_uuid?: string } | null>(
    token,
    "POST",
    `${base}/triggers/${trigger.trigger_uuid}/builds`,
    { branch: "main" },
  );
  return started?.build_uuid;
};

/**
 * Builds the outpost Worker of each of a repo's containers, and deletes the
 * Workers and container applications of containers the repo no longer has:
 * 1. Commits the container's source to its Artifacts repo, unless it's the
 *    source that the Worker was last built from.
 * 2. Creates the Worker as a placeholder, if it doesn't exist.
 * 3. Creates the Worker's build config, and starts its first build, if it has
 *    none. Later pushes to the Artifacts repo start builds by themselves. A
 *    build builds the image and deploys the Worker.
 * Resolves to the builds it started.
 */
export const deployOutposts = async (
  env: OutpostsEnv,
  repo: string,
  outpost: OutpostConfig | undefined,
  files: Record<string, string>,
  executables: string[] = [],
): Promise<StartedBuild[]> => {
  const settings = await settingsOf(env);
  const token = await env.CLOUDFLARE_BUILDS_TOKEN.get();
  const started: StartedBuild[] = [];
  const kv = env.FACTORY_KV;
  const previous = ((await kv.get(workersKey(repo), "json")) ?? {}) as Record<string, string>;
  const current: Record<string, string> = {};
  for (const [id, container] of Object.entries(outpost?.containers ?? {})) {
    const worker = await outpostWorkerName(settings, repo, id);
    current[id] = worker;
    const source = outpostSource(settings, worker, container, files, env.ACCOUNTS);
    const sourceExecutables = executables.map((path) => `.factory/${path}`).sort();
    const entries = Object.entries(source).sort(([a], [b]) => a.localeCompare(b));
    const hash = await sha256(JSON.stringify([entries, sourceExecutables]));
    if ((await kv.get(sourceKey(worker))) === hash) continue;
    const artifact = await ensureRepo(token, settings.accountId, settings.namespace, worker);
    const write = await repoToken(token, settings.accountId, settings.namespace, worker);
    const commit = await pushSource(artifact.remote, write, source, sourceExecutables, `${repo}: container ${id}`);
    const tag = await ensureWorker(token, settings, worker);
    const uuid = await build(token, settings, worker, tag, artifact, await buildToken(token, settings.accountId, kv));
    await kv.put(sourceKey(worker), hash);
    started.push({ container: id, worker, tag, commit, hash, ...(uuid && { build: uuid }) });
    console.log(JSON.stringify({ repo, container: id, worker, building: true }));
  }
  for (const [id, worker] of Object.entries(previous)) {
    if (current[id] === worker) continue;
    await deleteOutpostWorker(token, settings.accountId, worker);
    await deleteRepo(token, settings.accountId, settings.namespace, worker);
    await kv.delete(sourceKey(worker));
    console.log(JSON.stringify({ repo, container: id, worker, deleted: true }));
  }
  if (Object.keys(current).length) await kv.put(workersKey(repo), JSON.stringify(current));
  else await kv.delete(workersKey(repo));
  return started;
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
 * the Worker's key. Resolves to "building" while the Worker is the
 * placeholder that stands until the image's first build deploys. Throws for
 * any other failure, which the router doesn't retry, since the Worker may
 * already have queued the run.
 */
export const postRun = async (env: OutpostsEnv, run: Run): Promise<RunResult> => {
  const settings = await settingsOf(env);
  const worker = await outpostWorkerName(settings, run.repo, run.container);
  const body = JSON.stringify(run);
  const timestamp = String(Date.now());
  const signature = await signed(await runKey(await env.FACTORY_ROOT_KEY.get(), worker), timestamp, body);
  const url = `https://${worker}.${await subdomain(env, settings)}.workers.dev/runs`;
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
  if (!response.ok) {
    throw new Error(`The container \`${run.container}\`'s Worker ${worker} refused the run with status ${response.status}: ${text.slice(0, 500)}`);
  }
  return "queued";
};
