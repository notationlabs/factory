import type { Instance, ShellAccess, ShellRequest } from "../contracts/hub.ts";
import type { AccessPermission } from "../contracts/router.ts";
import { allowedRepos } from "./access.ts";
import {
  authorize,
  mintTokens,
  page,
  permitted,
  type RemoteDeployer,
  type RouterStore,
  signedIn,
  signInChannel,
} from "./handle.ts";
import { deriveKey, hmacHex, timingSafeEqual } from "./keys.ts";
import { base64url, fromBase64url, isBranchName } from "./run.ts";
import { parseInstanceName, SESSION_PATH, type SessionRecord, sessionUrl } from "./sessions.ts";

/**
 * `GET /admin/serves`: whether the hub has an outpost for the repo, and the
 * outpost's containers. It answers that the hub doesn't serve the repo
 * unless a role lets the person use `containers:ssh`, `sessions:resume` or
 * `jobs:pause` on it.
 */
export type ServesResult = { repo: string; serves: boolean; containers: string[] };

/** `GET /admin/instances`. Without `container`, the instances of each of the outpost's containers. */
export type InstancesResult = { instances: Instance[] };

/** A session, with its URL, and whether a run has reported the runtime's session, which `resume` needs. */
export type SessionInfo = SessionRecord & { url: string; resumable: boolean };

/** `GET /admin/sessions`, newest first. */
export type SessionsResult = { sessions: SessionInfo[] };

/**
 * The answer to `POST /admin/shell` and `POST /admin/sessions/<id>/resume`:
 * the deployer's answer, and the lease token. The first answer has the
 * token, and renewals don't. The CLI sends the token as `authorization:
 * Bearer <token>` with each renewal and the release, in place of the admin
 * session, so the lease can outlive the admin session.
 */
export type LeaseAccess = ShellAccess & { leaseToken?: string };

/** The body of a renewal, and of a release. */
export type LeaseRequest = { lease: string };

/** How long a lease token lasts. A connection can't be renewed for longer than this. */
export const LEASE_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * What a lease token lets its holder renew and release: the lease `lease`
 * on the instance `instance` of `container` in `repo`, for the person
 * `login` with the platform ID `id`. `session` is the resumed session's ID,
 * or null for a shell. `expires` is in ms since the epoch.
 */
type LeaseGrant = {
  login: string;
  id: string;
  repo: string;
  container: string;
  instance: string;
  lease: string;
  session: string | null;
  expires: number;
};

const leaseKey = (rootKey: string) => deriveKey(rootKey, "router:lease");

/** A lease token: the grant as base64url JSON, a dot, and the signature of the base64url text. */
const signLease = async (rootKey: string, grant: LeaseGrant) => {
  const body = base64url(JSON.stringify(grant));
  return `${body}.${await hmacHex(await leaseKey(rootKey), body)}`;
};

/** The grant in a lease token, if the router signed it and it hasn't expired. */
const verifyLease = async (rootKey: string, token: string): Promise<LeaseGrant | undefined> => {
  const dot = token.lastIndexOf(".");
  if (dot < 0) return undefined;
  const body = token.slice(0, dot);
  if (!timingSafeEqual(token.slice(dot + 1), await hmacHex(await leaseKey(rootKey), body))) return undefined;
  try {
    const grant = JSON.parse(fromBase64url(body)) as LeaseGrant;
    return grant.expires > Date.now() ? grant : undefined;
  } catch {
    return undefined;
  }
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const MAX_LEASE_LENGTH = 100;

const readBody = async (request: Request): Promise<Record<string, unknown> | Response> => {
  try {
    const body = (await request.json()) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {}
  return json(400, { error: "the body isn't a JSON object" });
};

const isLease = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= MAX_LEASE_LENGTH;

/** The instance name's error, if it isn't one that the router can hand to the deployer. */
const badName = (name: unknown) => {
  if (typeof name !== "string") return "the body needs name";
  const parsed = parseInstanceName(name);
  if (!parsed) return `${name} isn't an instance name: it is worktree:<branch> or scratch:<conversation>`;
  if ("branch" in parsed && !isBranchName(parsed.branch)) return `${parsed.branch} isn't a branch name`;
  return undefined;
};

const sessionInfo = (origin: string, record: SessionRecord): SessionInfo => ({
  ...record,
  url: sessionUrl(origin, record.id),
  resumable: record.runtimeSession !== undefined,
});

/**
 * The deployer's optional method `key`, called on the deployer. A Workers RPC
 * stub answers every property as a remote method, `bind` included, so the
 * method can't be bound with `Function.prototype.bind`.
 */
const call = <K extends "shell" | "instances" | "release">(deployer: RemoteDeployer | undefined, key: K) => {
  const method = deployer?.[key];
  if (!deployer || !method) return undefined;
  return ((...args: unknown[]) => (deployer[key] as (...args: unknown[]) => unknown)(...args)) as NonNullable<RemoteDeployer[K]>;
};

/**
 * What a shell or resume in the repo's container needs from the router:
 * the deployer's `shell`, the outpost's container, and new tokens.
 */
const prepare = async (store: RouterStore, repo: string, container: string) => {
  const shell = call(store.deployer, "shell");
  if (!shell) return json(501, { error: "The hub's deployer can't open shells in containers." });
  const outpost = await store.outpost(repo);
  if (!outpost) return json(404, { error: `The hub has no outpost for ${repo}.` });
  const entry = outpost.containers[container];
  if (!entry) return json(404, { error: `The outpost of ${repo} has no container ${container}.` });
  try {
    const minted = await mintTokens(store, outpost, repo, container);
    return { shell, outpost, grant: { runtimes: entry.runtimes, files: entry.files ?? {}, ...minted } };
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/**
 * Has the deployer open or renew the shell. The answer to an open has a
 * lease token for `person`, for the session `session` or a shell.
 */
const open = async (
  store: RouterStore,
  shell: NonNullable<RemoteDeployer["shell"]>,
  request: ShellRequest,
  person: { login: string; id: string },
  session: string | null,
) => {
  let access: Awaited<ReturnType<typeof shell>>;
  try {
    access = await shell(request);
  } catch (error) {
    return json(502, { error: message(error) });
  }
  if (access === "lapsed") return json(410, { error: "The instance no longer has the lease, because it lapsed." });
  if ("refused" in access) return json(access.refused, { error: access.error });
  if (request.lease !== undefined) return json(200, access satisfies LeaseAccess);
  const grant: LeaseGrant = {
    login: person.login,
    id: person.id,
    repo: request.repo,
    container: request.container,
    instance: request.name,
    lease: access.lease,
    session,
    expires: Date.now() + LEASE_TOKEN_TTL_MS,
  };
  const result: LeaseAccess = { ...access, leaseToken: await signLease(await store.rootKey(), grant) };
  return json(200, result);
};

/**
 * The grant of the request's lease token, if it is for `lease` and for the
 * session `session` or a shell. Otherwise a response: 400 without a lease,
 * and 401 without a good token for the lease. A renewal or a release takes
 * the lease token, and never the admin session, so it can't need a new
 * sign-in.
 */
const leaseGrant = async (request: Request, store: RouterStore, lease: unknown, session: string | null) => {
  if (!isLease(lease)) return json(400, { error: "the body needs lease" });
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const grant = token ? await verifyLease(await store.rootKey(), token) : undefined;
  if (!grant || grant.lease !== lease || grant.session !== session) {
    return json(401, { error: "send the lease token that the hub answered with the lease" });
  }
  return grant;
};

/**
 * The grant as `leaseGrant` finds it, if a role still lets its person use
 * `permission` on its repo. Otherwise also 403 without the permission, and
 * 502 if the platform can't say.
 */
const leaseHolder = async (
  request: Request,
  store: RouterStore,
  permission: AccessPermission,
  lease: unknown,
  session: string | null,
) => {
  const grant = await leaseGrant(request, store, lease, session);
  if (grant instanceof Response) return grant;
  const channel = signInChannel(store);
  if (channel instanceof Response) return channel;
  const person = await permitted(store, { person: { login: grant.login, id: grant.id }, channel }, permission, grant.repo);
  return person instanceof Response ? person : grant;
};

const CONNECT: AccessPermission[] = ["containers:ssh", "sessions:resume", "jobs:pause"];

/** `GET /admin/serves`. A 502 if the hub has an outpost for the repo, and the platform can't say whether the person has a role. */
const serves = async (request: Request, url: URL, store: RouterStore) => {
  const repo = url.searchParams.get("repo");
  if (!repo) return json(400, { error: "name the repo with ?repo=<owner/name>" });
  const found = await signedIn(request, store);
  if (found instanceof Response) return found;
  const no: ServesResult = { repo, serves: false, containers: [] };
  // Comes before the roles, which the platform can't say once the hub's App is uninstalled from the repo.
  const outpost = await store.outpost(repo);
  if (!outpost) return json(200, no);
  try {
    const usable = await allowedRepos(store.config.operators, found.channel, found.person, CONNECT, [repo]);
    return json(200, usable.length ? ({ repo, serves: true, containers: Object.keys(outpost.containers ?? {}) } satisfies ServesResult) : no);
  } catch (error) {
    return json(502, { error: `the hub couldn't check ${found.person.login}'s roles: ${message(error)}` });
  }
};

/** `GET /admin/instances`. */
const instances = async (request: Request, url: URL, store: RouterStore) => {
  const repo = url.searchParams.get("repo");
  if (!repo) return json(400, { error: "name the repo with ?repo=<owner/name>" });
  const person = await authorize(request, store, "containers:ssh", repo);
  if (person instanceof Response) return person;
  const list = call(store.deployer, "instances");
  if (!list) return json(501, { error: "The hub's deployer can't list container instances." });
  const outpost = await store.outpost(repo);
  if (!outpost) return json(404, { error: `The hub has no outpost for ${repo}.` });
  const named = url.searchParams.get("container");
  if (named && !outpost.containers[named]) return json(404, { error: `The outpost of ${repo} has no container ${named}.` });
  const containers = named ? [named] : Object.keys(outpost.containers);
  try {
    const result: InstancesResult = { instances: (await Promise.all(containers.map((c) => list(repo, c)))).flat() };
    return json(200, result);
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/**
 * Renews a shell's or a resume's lease, on the repo, container and instance
 * in the lease token. It doesn't read the session, so a renewal works after
 * the session's record or agent changes. The runner already has the
 * session for a lease that it holds.
 */
const renew = async (request: Request, store: RouterStore, permission: AccessPermission, lease: unknown, session: string | null) => {
  const grant = await leaseHolder(request, store, permission, lease, session);
  if (grant instanceof Response) return grant;
  const prepared = await prepare(store, grant.repo, grant.container);
  if (prepared instanceof Response) return prepared;
  console.log(
    JSON.stringify({
      operator: grant.login,
      repo: grant.repo,
      container: grant.container,
      instance: grant.instance,
      ...(session !== null && { session }),
      state: session === null ? "shell renewed" : "resume renewed",
    }),
  );
  const renewal: ShellRequest = { repo: grant.repo, container: grant.container, name: grant.instance, lease: grant.lease, ...prepared.grant };
  return open(store, prepared.shell, renewal, grant, session);
};

/** `POST /admin/shell`: opens a shell, or runs a command, in a container's instance, or renews its lease. */
const shell = async (request: Request, store: RouterStore) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (body.lease !== undefined) return renew(request, store, "containers:ssh", body.lease, null);
  const { repo, container, name, command } = body;
  if (typeof repo !== "string" || typeof container !== "string") return json(400, { error: "the body needs repo and container" });
  const bad = badName(name);
  if (bad) return json(400, { error: bad });
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string"))) {
    return json(400, { error: "command is a list of strings" });
  }
  const person = await authorize(request, store, "containers:ssh", repo);
  if (person instanceof Response) return person;
  const prepared = await prepare(store, repo, container);
  if (prepared instanceof Response) return prepared;
  console.log(JSON.stringify({ operator: person.login, repo, container, instance: name, state: "shell" }));
  return open(
    store,
    prepared.shell,
    {
      repo,
      container,
      name: name as string,
      ...(command !== undefined && { command: command as string[] }),
      ...prepared.grant,
    },
    person,
    null,
  );
};

/** Has the deployer end the lease of `grant`. */
const release = async (store: RouterStore, grant: LeaseGrant) => {
  const end = call(store.deployer, "release");
  if (!end) return json(501, { error: "The hub's deployer can't release container instances." });
  try {
    await end({ repo: grant.repo, container: grant.container, name: grant.instance, lease: grant.lease });
    return json(200, { ok: true });
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/** `POST /admin/release`: ends a shell's lease. */
const releaseShell = async (request: Request, store: RouterStore) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const grant = await leaseGrant(request, store, body.lease, null);
  return grant instanceof Response ? grant : release(store, grant);
};

/** `GET /admin/sessions`: the repo's sessions, the one with the latest dispatch first. */
const listSessions = async (request: Request, url: URL, store: RouterStore) => {
  const repo = url.searchParams.get("repo");
  if (!repo) return json(400, { error: "name the repo with ?repo=<owner/name>" });
  const person = await authorize(request, store, "sessions:resume", repo);
  if (person instanceof Response) return person;
  if (!store.sessions?.list) return json(501, { error: "The router can't list sessions." });
  const records = await store.sessions.list(repo);
  const newest = [...records].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const result: SessionsResult = { sessions: newest.map((record) => sessionInfo(url.origin, record)) };
  return json(200, result);
};

/**
 * The session `id`, if the person may resume it. Otherwise a response: 401
 * without a good session, and 404 both for an unknown session and for one
 * that the person may not resume, so nobody learns which IDs exist.
 */
const sessionFor = async (request: Request, store: RouterStore, id: string) => {
  const found = await signedIn(request, store);
  if (found instanceof Response) return found;
  const missing = json(404, { error: `The hub has no session ${id} that you may resume.` });
  const record = await store.sessions?.get(id);
  if (!record) return missing;
  const person = await permitted(store, found, "sessions:resume", record.repo);
  if (person instanceof Response) return person.status === 403 ? missing : person;
  return { record, person };
};

/**
 * `POST /admin/sessions/<id>/resume`: opens the agent's interactive
 * interface on its session, or renews its lease. A renewal goes to the
 * container and instance in the lease token, which the lease was opened
 * on, even if the session's runs moved to another instance.
 */
const resume = async (request: Request, store: RouterStore, id: string) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (body.lease !== undefined) return renew(request, store, "sessions:resume", body.lease, id);
  const found = await sessionFor(request, store, id);
  if (found instanceof Response) return found;
  const { record, person } = found;
  if (!record.runtimeSession) {
    return json(409, { error: `The session ${id} has no runtime session yet. Its runs haven't reported one.` });
  }
  const prepared = await prepare(store, record.repo, record.container);
  if (prepared instanceof Response) return prepared;
  const agent = prepared.outpost.agents[record.agent];
  if (!agent) return json(404, { error: `The outpost of ${record.repo} no longer has the agent ${record.agent}.` });
  console.log(JSON.stringify({ operator: person.login, session: id, state: "resume" }));
  return open(
    store,
    prepared.shell,
    {
      repo: record.repo,
      container: record.container,
      name: record.instance,
      session: { conversation: record.conversation, agent: { ...agent, id: record.agent }, runtimeSession: record.runtimeSession },
      ...prepared.grant,
    },
    person,
    id,
  );
};

/** `POST /admin/sessions/<id>/release`: ends a resume's lease, which saves the session. */
const releaseSession = async (request: Request, store: RouterStore, id: string) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const grant = await leaseGrant(request, store, body.lease, id);
  return grant instanceof Response ? grant : release(store, grant);
};

/**
 * The routes under `/admin/` that `factory container ssh` and `factory
 * container resume` call, or undefined for another route. `route` is the
 * path after `/admin/`. Each takes the admin session as `authorization:
 * Bearer <session>`, except renewals and releases, which take the lease
 * token instead. Each answers JSON. An error is `{ error }`: 400 for a bad
 * request, 401 without a good session or lease token, 403 without the
 * permission, 404 for a repo, container or session that the hub doesn't
 * have, 409 for a session with no runtime session yet, 410 for a renewal of
 * a lease that the instance no longer has, 501 if the hub's deployer can't
 * open shells, and 502 if the deployer or the platform failed. A session
 * that the person may not resume answers 404, as an unknown one does. A
 * shell or resume that the instance refuses passes on its 409 or 422.
 *
 * GET  serves?repo=<owner/name>                     → ServesResult     signed in, and either below
 * GET  instances?repo=<owner/name>[&container=<id>] → InstancesResult  containers:ssh
 * POST shell                    ShellRequest*       → LeaseAccess      containers:ssh
 * POST shell                    LeaseRequest†       → LeaseAccess      containers:ssh
 * POST release                  LeaseRequest†       → { ok: true }     containers:ssh
 * GET  sessions?repo=<owner/name>                   → SessionsResult   sessions:resume
 * GET  sessions/<id>                                → SessionInfo      sessions:resume
 * POST sessions/<id>/resume     {}                  → LeaseAccess      sessions:resume
 * POST sessions/<id>/resume     LeaseRequest†       → LeaseAccess      sessions:resume
 * POST sessions/<id>/release    LeaseRequest†       → { ok: true }     sessions:resume
 *
 * *Only `repo`, `container`, `name` and `command`. The router adds the rest.
 * †With the lease token. The router takes the repo, container and instance
 * from the token. It checks the person's roles again on each renewal, and
 * not on a release.
 *
 * A shell or resume answer gives a lease and a lease token. The CLI asks
 * again with the lease before `leaseMs` have passed, for as long as it is
 * connected, and releases it when it disconnects. The token lasts
 * `LEASE_TOKEN_TTL_MS`.
 */
export const containerRoutes = (request: Request, route: string, store: RouterStore): Promise<Response> | undefined => {
  const url = new URL(request.url);
  const { method } = request;
  if (method === "GET" && route === "serves") return serves(request, url, store);
  if (method === "GET" && route === "instances") return instances(request, url, store);
  if (method === "POST" && route === "shell") return shell(request, store);
  if (method === "POST" && route === "release") return releaseShell(request, store);
  if (method === "GET" && route === "sessions") return listSessions(request, url, store);
  const match = /^sessions\/([^/]+)(?:\/(resume|release))?$/.exec(route);
  if (!match) return undefined;
  let id: string;
  try {
    id = decodeURIComponent(match[1]!);
  } catch {
    return Promise.resolve(json(404, { error: "The hub has no session with that ID." }));
  }
  if (method === "GET" && !match[2]) {
    return sessionFor(request, store, id).then((found) =>
      found instanceof Response ? found : json(200, sessionInfo(url.origin, found.record)),
    );
  }
  if (method === "POST" && match[2] === "resume") return resume(request, store, id);
  if (method === "POST" && match[2] === "release") return releaseSession(request, store, id);
  return undefined;
};

/** `GET /s/<id>`: a page for a browser that opens a session's URL, which says how to resume it. */
export const sessionPage = (request: Request) => {
  const url = new URL(request.url);
  const id = url.pathname.slice(SESSION_PATH.length);
  // Only a session ID's characters, so the page can't suggest a command that does something else.
  if (!/^[0-9a-z]{1,32}$/.test(id)) return page(404, "This URL names no session.");
  // The page doesn't look the session up, so it doesn't tell anyone which IDs exist.
  return page(200, `To open this session in a terminal, run: factory container resume ${sessionUrl(url.origin, id)}`);
};
