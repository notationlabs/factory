import { cloudflare, cloudflareOrNone } from "./cloudflare-api.ts";
import type { KVNamespace } from "../workers/types.ts";

export type WorkersBuild = {
  build_uuid: string;
  status: "queued" | "initializing" | "running" | "stopped";
  build_outcome: "success" | "fail" | "skipped" | "cancelled" | "terminated" | null;
  build_trigger_metadata?: { commit_hash?: string };
};

const base = (accountId: string) => `/accounts/${accountId}/builds`;

/** The latest builds of the Worker `tag`, or none if the Worker doesn't exist. */
export const listBuilds = async (token: string, accountId: string, tag: string) =>
  (await cloudflareOrNone<WorkersBuild[]>(token, "GET", `${base(accountId)}/workers/${tag}/builds?per_page=25`)) ?? [];

export const cancelBuild = (token: string, accountId: string, uuid: string) =>
  cloudflare(token, "PUT", `${base(accountId)}/builds/${uuid}/cancel`);

/** The uuid of the trigger that builds the Worker `tag`, if it has one. */
export const getTrigger = async (token: string, accountId: string, tag: string) =>
  (await cloudflareOrNone<{ trigger_uuid: string }[]>(token, "GET", `${base(accountId)}/workers/${tag}/triggers`))?.[0]?.trigger_uuid;

export const deleteTrigger = (token: string, accountId: string, trigger: string) =>
  cloudflareOrNone(token, "DELETE", `${base(accountId)}/triggers/${trigger}`);

/** Starts a build of `main`, and resolves to its uuid if Workers Builds returns one. */
export const startBuild = async (token: string, accountId: string, trigger: string) =>
  (await cloudflare<{ build_uuid?: string } | null>(token, "POST", `${base(accountId)}/triggers/${trigger}/builds`, { branch: "main" }))
    ?.build_uuid;

/** Makes each push to `main` of the Artifacts repo build and deploy the Worker `tag`. */
export const createTrigger = async (
  token: string,
  { accountId, namespace, tag, repoId, repoName, buildToken }: {
    accountId: string;
    namespace: string;
    tag: string;
    repoId: string;
    repoName: string;
    buildToken: string;
  },
) => {
  const build = {
    build_command: "",
    deploy_command: "npx wrangler deploy",
    build_token_uuid: buildToken,
    root_directory: "/",
  };
  await cloudflare(token, "POST", `${base(accountId)}/workers`, {
    script_tag: tag,
    previews_enabled: false,
    previews_base_config: build,
    production_settings: build,
    git_repository: {
      provider_type: "cloudflare_artifacts",
      provider_account_id: namespace,
      provider_account_name: namespace,
      repo_id: repoId,
      repo_name: repoName,
      branch: "main",
    },
  });
};

/**
 * Registers the user API token `token` with Workers Builds, which deploys
 * with it, unless it's already registered. Resolves to the uuid that Workers
 * Builds gave it.
 */
export const registerBuildToken = async (token: string, accountId: string, kv: KVNamespace) => {
  const { id } = await cloudflare<{ id: string }>(token, "GET", "/user/tokens/verify");
  const key = `build-token/${id}`;
  const cached = await kv.get(key);
  if (cached) return cached;
  const tokens = await cloudflare<{ build_token_uuid: string; cloudflare_token_id: string }[]>(token, "GET", `${base(accountId)}/tokens`);
  const uuid =
    tokens.find((t) => t.cloudflare_token_id === id)?.build_token_uuid ??
    (
      await cloudflare<{ build_token_uuid: string }>(token, "POST", `${base(accountId)}/tokens`, {
        build_token_name: "notation-factory-deployer",
        build_token_secret: token,
        cloudflare_token_id: id,
      })
    ).build_token_uuid;
  await kv.put(key, uuid);
  return uuid;
};
