import {
  type ContainerBuild,
  type DeployLog,
  type FactoryStatus,
  type FailedDelivery,
  type Inbox,
  type OutpostConfig,
  outpostKey,
  type RemoteChannel,
  type RemoteDeployer,
  type RemoteTokenProvider,
  type RepoDeploy,
  type RouterConfig,
  type RouterStore,
  runSignal,
  type SessionRecord,
  type SessionStore,
} from "@notation/factory/router";
import type { JobsEnv } from "./durable-jobs.ts";
import type { DeliveryInbox } from "./inbox.ts";
import type { JobQueue } from "./job-queue.ts";
import type { RepoSync } from "./repo-sync.ts";
import type { DurableObjectNamespace, Fetcher, KVNamespace, R2Bucket, SecretsStoreSecret } from "./types.ts";

export type RouterEnv = {
  FACTORY_KV: KVNamespace;
  FACTORY_BUCKET: R2Bucket;
  FACTORY_ROOT_KEY: SecretsStoreSecret;
  FACTORY_SYNC_KEY?: SecretsStoreSecret;
  FACTORY_DEPLOYER?: RemoteDeployer;
  INBOX: DurableObjectNamespace<DeliveryInbox>;
  JOBS: DurableObjectNamespace<JobQueue>;
  REPO_SYNC: DurableObjectNamespace<RepoSync>;
} & JobsEnv & Record<string, unknown>;

/** The KV prefix of the failed deliveries, which the inbox writes when a delivery fails. */
export const FAILED_PREFIX = "deliveries/failed/";

export const failedKey = (connection: string, id: string) => `${FAILED_PREFIX}${connection}/${id}`;

/** The inbox: a `DeliveryInbox` object for each delivery, named by its connection and id. */
const inbox = (env: RouterEnv): Inbox => {
  const object = (connection: string, id: string) => env.INBOX.get(env.INBOX.idFromName(`${connection}/${id}`));
  return {
    receive: (record) => object(record.connection, record.id).receive(record),
    replay: (connection, id, origin) => object(connection, id).replay(origin),
    heartbeat: (connection, id, run, beat) => object(connection, id).heartbeat(run, beat),
    record: (connection, id) => object(connection, id).record(),
    restart: (connection, id, run, origin) => object(connection, id).restart(run, origin),
    failed: async () => (await listJson<FailedDelivery>(env.FACTORY_KV, FAILED_PREFIX)).map(({ value }) => value),
  };
};

/** The KV prefix of each repo's last deploy, which the router writes when it deploys the repo. */
export const DEPLOYS_PREFIX = "deploys/";

/** The KV prefix of each container's latest build, as `builds/<repo>/<container>`. */
export const BUILDS_PREFIX = "builds/";

const deployKey = (repo: string) => `${DEPLOYS_PREFIX}${repo.toLowerCase()}`;

const buildKey = (repo: string, container: string) => `${BUILDS_PREFIX}${repo.toLowerCase()}/${container}`;

/** Each key in KV under `prefix`. */
const listKeys = async (kv: KVNamespace, prefix: string) => {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix, ...(cursor && { cursor }) });
    keys.push(...page.keys.map(({ name }) => name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return keys;
};

/** Each key in KV under `prefix`, with its value. */
const listJson = async <T>(kv: KVNamespace, prefix: string) => {
  const keys = await listKeys(kv, prefix);
  const values = await Promise.all(keys.map((key) => kv.get(key, "json") as Promise<T | null>));
  return keys.flatMap((key, i) => (values[i] ? [{ key, value: values[i] as T }] : []));
};

type DeployRecord = { repo: string; status: FactoryStatus };

const deploys = (env: RouterEnv): DeployLog => {
  const kv = env.FACTORY_KV;
  return {
    put: (repo, status) => kv.put(deployKey(repo), JSON.stringify({ repo, status } satisfies DeployRecord)),
    remove: async (repo) => {
      const builds = await listKeys(kv, `${BUILDS_PREFIX}${repo.toLowerCase()}/`);
      await Promise.all([kv.delete(deployKey(repo)), ...builds.map((key) => kv.delete(key))]);
    },
    status: async (repo) => ((await kv.get(deployKey(repo), "json")) as DeployRecord | null)?.status,
    build: async (repo, container) => ((await kv.get(buildKey(repo, container), "json")) ?? undefined) as ContainerBuild | undefined,
    putBuild: (repo, container, build) => kv.put(buildKey(repo, container), JSON.stringify(build)),
    pruneBuilds: async (repo, containers) => {
      const kept = new Set(containers.map((container) => buildKey(repo, container)));
      const builds = await listKeys(kv, `${BUILDS_PREFIX}${repo.toLowerCase()}/`);
      await Promise.all(builds.filter((key) => !kept.has(key)).map((key) => kv.delete(key)));
    },
    repos: async () => (await listKeys(kv, DEPLOYS_PREFIX)).map((key) => key.slice(DEPLOYS_PREFIX.length)),
    list: async () => {
      const [records, builds] = await Promise.all([
        listJson<DeployRecord>(kv, DEPLOYS_PREFIX),
        listJson<ContainerBuild>(kv, BUILDS_PREFIX),
      ]);
      const repos = new Map<string, RepoDeploy>(
        records.map(({ value }) => [value.repo.toLowerCase(), { ...value, builds: {} }]),
      );
      for (const { key, value } of builds) {
        const path = key.slice(BUILDS_PREFIX.length);
        const slash = path.lastIndexOf("/");
        const deploy = repos.get(path.slice(0, slash));
        if (deploy) deploy.builds[path.slice(slash + 1)] = value;
      }
      return [...repos.values()];
    },
  };
};

/** The KV prefix of each session's record, as `sessions/<session ID>`. */
export const SESSIONS_PREFIX = "sessions/";

/** The KV prefix of each repo's list of its sessions, as `session-repos/<repo>/<session ID>`. */
export const SESSION_REPOS_PREFIX = "session-repos/";

/**
 * How long KV keeps a session's record and its list entry after they were
 * last written, in seconds. Each dispatch writes them again, so a session
 * that has had no run for 30 days is forgotten.
 */
export const SESSION_TTL_S = 30 * 24 * 60 * 60;

const sessionRepoPrefix = (repo: string) => `${SESSION_REPOS_PREFIX}${repo.toLowerCase()}/`;

const sessions = (env: RouterEnv): SessionStore => {
  const kv = env.FACTORY_KV;
  const get = async (id: string) => ((await kv.get(`${SESSIONS_PREFIX}${id}`, "json")) ?? undefined) as SessionRecord | undefined;
  return {
    get,
    put: async (record) => {
      const options = { expirationTtl: SESSION_TTL_S };
      await Promise.all([
        kv.put(`${SESSIONS_PREFIX}${record.id}`, JSON.stringify(record), options),
        kv.put(`${sessionRepoPrefix(record.repo)}${record.id}`, "1", options),
      ]);
    },
    list: async (repo) => {
      const prefix = sessionRepoPrefix(repo);
      const records = await Promise.all((await listKeys(kv, prefix)).map((key) => get(key.slice(prefix.length))));
      return records.filter((record): record is SessionRecord => record?.repo.toLowerCase() === repo.toLowerCase());
    },
  };
};

/** The object of a repo's jobs that have a durable workflow. GitHub doesn't tell upper and lower case apart in a repo's name. */
const hubOf = (env: RouterEnv, repo: string) => env.JOB_HUBS.getByName(repo.toLowerCase());

/** The router's store, which the router Worker and the inbox's objects share. */
export const routerStore = async (env: RouterEnv, background?: (task: Promise<unknown>) => void): Promise<RouterStore> => ({
  config: ((await env.FACTORY_KV.get("config", "json")) ?? {}) as Partial<RouterConfig>,
  // Each channel is a Worker that the router binds as a service.
  channel: (binding) => env[binding] as RemoteChannel | undefined,
  tokenProvider: (binding) => env[binding] as RemoteTokenProvider | undefined,
  service: ({ binding, key }) => {
    const service = env[binding] as Fetcher | undefined;
    const secret = env[key] as SecretsStoreSecret | undefined;
    return service && secret && { fetch: (request) => service.fetch(request), key: () => secret.get() };
  },
  outpost: async (repo) =>
    ((await env.FACTORY_KV.get(outpostKey(repo), "json")) ?? undefined) as OutpostConfig | undefined,
  deployer: env.FACTORY_DEPLOYER,
  rootKey: () => env.FACTORY_ROOT_KEY.get(),
  syncKey: async () => env.FACTORY_SYNC_KEY?.get(),
  inbox: inbox(env),
  jobs: {
    usage: (runtime) => env.JOBS.get(env.JOBS.idFromName("usage")).usage(runtime),
    enqueue: (job) => job.durable ? hubOf(env, job.repo).enqueueJob(job) : env.JOBS.get(env.JOBS.idFromName(job.repo.toLowerCase())).enqueue(job),
    // The old queue names a run with a UUID, which has no `_`.
    signal: (repo, run, event) => run.includes("_")
      ? hubOf(env, repo).signal(run, runSignal(event))
      : env.JOBS.get(env.JOBS.idFromName(repo.toLowerCase())).signal(run, event),
    pause: async (repo, request) => {
      const [old, jobs] = await Promise.all([
        env.JOBS.get(env.JOBS.idFromName(repo.toLowerCase())).pause(request),
        hubOf(env, repo).pause(repo, request),
      ]);
      return (old || jobs) && [...old ?? [], ...jobs ?? []];
    },
    stop: (repo, request) => hubOf(env, repo).stop(repo, request),
  },
  deploys: deploys(env),
  sessions: sessions(env),
  queueDeploys: async (changes) => {
    await Promise.all(changes.map((change) => env.REPO_SYNC.get(env.REPO_SYNC.idFromName(change.repo.toLowerCase())).start(change)));
  },
  ...(background && { background }),
});
