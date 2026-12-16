import { cloudflare, cloudflareList } from "./cloudflare-api.ts";
import { DeploymentRejected, type Source, type Target, type WatchedBuild } from "./protocol.ts";

export type Build = {
  build_uuid: string;
  status: "queued" | "initializing" | "running" | "stopped";
  build_outcome: "success" | "fail" | "skipped" | "cancelled" | "terminated" | null;
  build_trigger_metadata?: { commit_hash?: string; branch?: string };
  created_on: string;
  trigger?: { trigger_uuid: string };
};

type Trigger = {
  trigger_uuid: string;
  external_script_id: string;
  branch_includes: string[];
  branch_excludes?: string[];
  build_command: string;
  deploy_command: string;
  root_directory: string;
  repo_connection: {
    provider_type: string;
    provider_account_id: string;
    repo_id: string;
    repo_name: string;
  };
};

const base = (accountId: string) => `/accounts/${accountId}/builds`;
const legacyCommand = "npx wrangler deploy";
const command = (owner: string) => `node factory-deploy.mjs ${owner}`;
export const publicationSettings = (owner: string, source: Source) => ({
  deploy_command: command(owner),
  environment_variables: {
    FACTORY_PUBLISH_KEY: { value: source.publishKey, is_secret: true },
    FACTORY_ROUTER: { value: source.router, is_secret: false },
    FACTORY_WORKER: { value: source.worker, is_secret: false },
  },
});

export const buildsFor = async (token: string, accountId: string, tag: string) => {
  const builds = await cloudflareList<Build>(token, `${base(accountId)}/workers/${encodeURIComponent(tag)}/builds`, 200);
  if (builds.some((build) => !build.build_uuid) || new Set(builds.map((build) => build.build_uuid)).size !== builds.length) {
    throw new Error(`Invalid or changing Workers Builds history for ${tag}.`);
  }
  return builds;
};

export type BuildEvidence = Pick<Build, "build_uuid" | "status" | "build_trigger_metadata" | "trigger">;

export const matchesBuild = (build: BuildEvidence, watched: WatchedBuild & { build?: string }) => {
  if (watched.trigger && build.trigger && build.trigger.trigger_uuid !== watched.trigger) return false;
  const metadata = build.build_trigger_metadata;
  if (metadata?.branch && metadata.branch !== "main") return false;
  if (metadata?.commit_hash && metadata.commit_hash !== watched.commit) return false;
  return watched.build ? build.build_uuid === watched.build : metadata?.commit_hash === watched.commit;
};

export const triggerFor = async (token: string, target: Target, worker: string, tag: string, repoId: string, owner?: string) => {
  const triggers = await cloudflareList<Trigger>(token, `${base(target.accountId)}/workers/${encodeURIComponent(tag)}/triggers`);
  if (!triggers.length) return;
  const trigger = triggers[0]!;
  const connection = trigger.repo_connection;
  if (
    triggers.length !== 1 || !trigger.trigger_uuid || trigger.external_script_id !== tag ||
    trigger.branch_includes?.length !== 1 || trigger.branch_includes[0] !== "main" || trigger.branch_excludes?.length ||
    (trigger.deploy_command !== legacyCommand && (!owner || trigger.deploy_command !== command(owner))) ||
    trigger.build_command !== "" || trigger.root_directory !== "/" ||
    connection?.provider_type !== "cloudflare_artifacts" || connection.provider_account_id !== target.namespace ||
    connection.repo_id !== repoId || connection.repo_name !== worker
  ) throw new DeploymentRejected(`Cannot verify the Workers Builds trigger for ${worker}.`);
  return { id: trigger.trigger_uuid, gated: trigger.deploy_command !== legacyCommand };
};

const buildToken = async (token: string, accountId: string) => {
  const { id } = await cloudflare<{ id: string }>(token, "GET", "/user/tokens/verify");
  const path = `${base(accountId)}/tokens`;
  const tokens = await cloudflare<{ build_token_uuid: string; cloudflare_token_id: string }[]>(token, "GET", path);
  const existing = tokens.find((t) => t.cloudflare_token_id === id);
  if (existing) return existing.build_token_uuid;
  const created = await cloudflare<{ build_token_uuid: string }>(token, "POST", path, {
    build_token_name: "notation-factory-deployer",
    build_token_secret: token,
    cloudflare_token_id: id,
  });
  return created.build_token_uuid;
};

export const createTrigger = async (
  token: string, target: Target, worker: string, tag: string, repoId: string,
  settings: { deploy_command: string; environment_variables?: ReturnType<typeof publicationSettings>["environment_variables"] },
) => {
  const build = {
    deploy_command: settings.deploy_command,
    build_command: "",
    build_token_uuid: await buildToken(token, target.accountId),
    root_directory: "/",
  };
  await cloudflare(token, "POST", `${base(target.accountId)}/workers`, {
    script_tag: tag,
    previews_enabled: false,
    previews_base_config: build,
    production_settings: { ...build, ...settings },
    git_repository: {
      provider_type: "cloudflare_artifacts",
      provider_account_id: target.namespace,
      provider_account_name: target.namespace,
      repo_id: repoId,
      repo_name: worker,
      branch: "main",
    },
  });
};

export const updateTrigger = (token: string, accountId: string, tag: string, settings: ReturnType<typeof publicationSettings>) =>
  cloudflare(token, "PATCH", `${base(accountId)}/workers/${encodeURIComponent(tag)}`, { production_settings: settings });

export const startBuild = (token: string, accountId: string, trigger: string, commit: string) =>
  cloudflare(token, "POST", `${base(accountId)}/triggers/${encodeURIComponent(trigger)}/builds`, {
    branch: "main", commit_hash: commit,
  });
