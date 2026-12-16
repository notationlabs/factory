import { cloudflare, CloudflareApiError, cloudflareList } from "./cloudflare-api.ts";
import type { Start, Target, WatchedBuild } from "./protocol.ts";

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
const command = "npx wrangler deploy";

export const buildsFor = async (token: string, accountId: string, tag: string) => {
  const builds = await cloudflareList<Build>(token, `${base(accountId)}/workers/${encodeURIComponent(tag)}/builds`, 200);
  if (builds.some((build) => !build.build_uuid) || new Set(builds.map((build) => build.build_uuid)).size !== builds.length) {
    throw new Error(`Invalid or changing Workers Builds history for ${tag}.`);
  }
  return builds;
};

export type BuildEvidence = Pick<Build, "build_uuid" | "status" | "build_trigger_metadata" | "trigger">;

export const matchesBuild = (build: BuildEvidence, watched: WatchedBuild) => {
  if (watched.trigger && build.trigger && build.trigger.trigger_uuid !== watched.trigger) return false;
  const metadata = build.build_trigger_metadata;
  if (metadata?.branch && metadata.branch !== "main") return false;
  if (metadata?.commit_hash && metadata.commit_hash !== watched.commit) return false;
  return watched.build ? build.build_uuid === watched.build : metadata?.commit_hash === watched.commit;
};

export const triggerFor = async (token: string, target: Target, worker: string, tag: string, repoId: string) => {
  const triggers = await cloudflareList<Trigger>(token, `${base(target.accountId)}/workers/${encodeURIComponent(tag)}/triggers`);
  if (!triggers.length) return;
  const trigger = triggers[0]!;
  const connection = trigger.repo_connection;
  if (
    triggers.length !== 1 || !trigger.trigger_uuid || trigger.external_script_id !== tag ||
    trigger.branch_includes?.length !== 1 || trigger.branch_includes[0] !== "main" || trigger.branch_excludes?.length ||
    trigger.deploy_command !== command || trigger.build_command !== "" || trigger.root_directory !== "/" ||
    connection?.provider_type !== "cloudflare_artifacts" || connection.provider_account_id !== target.namespace ||
    connection.repo_id !== repoId || connection.repo_name !== worker
  ) throw new Error(`Cannot verify the Workers Builds trigger for ${worker}.`);
  return trigger.trigger_uuid;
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

export const createTrigger = async (token: string, target: Target, worker: string, tag: string, repoId: string) => {
  const build = {
    build_command: "",
    deploy_command: command,
    build_token_uuid: await buildToken(token, target.accountId),
    root_directory: "/",
  };
  await cloudflare(token, "POST", `${base(target.accountId)}/workers`, {
    script_tag: tag,
    previews_enabled: false,
    previews_base_config: build,
    production_settings: build,
    git_repository: {
      provider_type: "cloudflare_artifacts",
      provider_account_id: target.namespace,
      provider_account_name: target.namespace,
      repo_id: repoId,
      repo_name: worker,
      branch: "main",
    },
  });
  const id = await triggerFor(token, target, worker, tag, repoId);
  if (!id) throw new Error(`Workers Builds has no trigger for ${worker}.`);
  return id;
};

export const startBuild = async (token: string, accountId: string, trigger: string, commit: string) => {
  const result = await cloudflare<{ build_uuid?: string } | null>(
    token, "POST", `${base(accountId)}/triggers/${encodeURIComponent(trigger)}/builds`, { branch: "main", commit_hash: commit },
  );
  return result?.build_uuid;
};

/** A timeout or server error can arrive after Cloudflare accepted the build. */
export const startRejected = (error: unknown) =>
  error instanceof CloudflareApiError && [400, 401, 403, 404, 422, 429].includes(error.status);

/** A lost POST response can leave only a new, timestamped UUID. Never guess between candidates. */
export const recoverStart = (builds: Build[], start: Start, trigger: string, commit: string) => {
  const candidates = builds.filter((build) => {
    if (start.before.includes(build.build_uuid)) return false;
    if (build.trigger && build.trigger.trigger_uuid !== trigger) return false;
    const meta = build.build_trigger_metadata;
    if (meta?.branch && meta.branch !== "main") return false;
    if (meta?.commit_hash) return meta.commit_hash === commit;
    return Date.parse(build.created_on) >= start.since - 1000;
  });
  if (candidates.length !== 1 || !candidates[0]?.build_uuid) {
    throw new Error(`Cannot confirm a unique Workers Build for commit ${commit}. Check the build history before retrying.`);
  }
  return candidates[0].build_uuid;
};
