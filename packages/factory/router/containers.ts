import type { Instance, ShellAccess, ShellRequest } from "../contracts/hub.ts";
import type { AccessPermission } from "../contracts/router.ts";
import { allowedRepos } from "./access.ts";
import { authorize, mintTokens, page, type RemoteDeployer, type RouterStore, signedIn } from "./handle.ts";
import { isBranchName } from "./run.ts";
import { parseInstanceName, SESSION_PATH, type SessionRecord, sessionUrl } from "./sessions.ts";

/**
 * `GET /admin/serves`: whether the hub has an outpost for the repo, and the
 * outpost's containers. It answers that the hub doesn't serve the repo
 * unless a role lets the person use `containers:ssh` or `sessions:resume`
 * on it.
 */
export type ServesResult = { repo: string; serves: boolean; containers: string[] };

/** `GET /admin/instances`. Without `container`, the instances of each of the outpost's containers. */
export type InstancesResult = { instances: Instance[] };

/** A session, with its URL, and whether a run has reported the runtime's session, which `resume` needs. */
export type SessionInfo = SessionRecord & { url: string; resumable: boolean };

/** `GET /admin/sessions`, newest first. */
export type SessionsResult = { sessions: SessionInfo[] };

/**
 * The answer to `POST /admin/sessions/<id>/resume`: the deployer's answer,
 * and the container and instance that the lease is on. The CLI sends them
 * back with each renewal and the release, so those reach the same instance
 * even if the session's runs move to another one.
 */
export type ResumeAccess = ShellAccess & { container: string; instance: string };

/** The body of a resume's renewal, and of its release. */
export type ResumeLease = { lease: string; container: string; instance: string };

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
 * What a shell or resume in the repo's container needs from the router:
 * the deployer's `shell`, the outpost's container, and new tokens.
 */
const prepare = async (store: RouterStore, repo: string, container: string) => {
  const shell = store.deployer?.shell?.bind(store.deployer);
  if (!shell) return json(501, { error: "The hub's deployer can't open shells in containers." });
  const outpost = await store.outpost(repo);
  if (!outpost) return json(404, { error: `The hub has no outpost for ${repo}.` });
  const entry = outpost.containers[container];
  if (!entry) return json(404, { error: `The outpost of ${repo} has no container ${container}.` });
  try {
    const { tokens, cloneToken } = await mintTokens(store, outpost, repo, container);
    return { shell, outpost, grant: { runtimes: entry.runtimes, files: entry.files ?? {}, tokens, cloneToken } };
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

const open = async (shell: NonNullable<RemoteDeployer["shell"]>, request: ShellRequest, add: Record<string, string> = {}) => {
  try {
    const access = await shell(request);
    if (access === "lapsed") return json(410, { error: "The instance no longer has the lease, because it lapsed." });
    if ("refused" in access) return json(access.refused, { error: access.error });
    return json(200, { ...(access satisfies ShellAccess), ...add });
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

const CONNECT: AccessPermission[] = ["containers:ssh", "sessions:resume"];

/** `GET /admin/serves`. A 502 if the platform can't say whether the person has a role. */
const serves = async (request: Request, url: URL, store: RouterStore) => {
  const repo = url.searchParams.get("repo");
  if (!repo) return json(400, { error: "name the repo with ?repo=<owner/name>" });
  const found = await signedIn(request, store);
  if (found instanceof Response) return found;
  let usable = false;
  try {
    for (const permission of CONNECT) {
      if ((await allowedRepos(store.config.operators, found.channel, found.person, permission, [repo])).length) {
        usable = true;
        break;
      }
    }
  } catch (error) {
    return json(502, { error: `the hub couldn't check ${found.person.login}'s roles: ${message(error)}` });
  }
  const outpost = usable ? await store.outpost(repo) : undefined;
  const result: ServesResult = { repo, serves: outpost !== undefined, containers: Object.keys(outpost?.containers ?? {}) };
  return json(200, result);
};

/** `GET /admin/instances`. */
const instances = async (request: Request, url: URL, store: RouterStore) => {
  const repo = url.searchParams.get("repo");
  if (!repo) return json(400, { error: "name the repo with ?repo=<owner/name>" });
  const person = await authorize(request, store, "containers:ssh", repo);
  if (person instanceof Response) return person;
  const list = store.deployer?.instances?.bind(store.deployer);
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

/** `POST /admin/shell`: opens a shell, or runs a command, in a container's instance. */
const shell = async (request: Request, store: RouterStore) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { repo, container, name, command, lease } = body;
  if (typeof repo !== "string" || typeof container !== "string") return json(400, { error: "the body needs repo and container" });
  const bad = badName(name);
  if (bad) return json(400, { error: bad });
  if (command !== undefined && (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== "string"))) {
    return json(400, { error: "command is a list of strings" });
  }
  if (lease !== undefined && !isLease(lease)) return json(400, { error: "lease isn't a lease" });
  const person = await authorize(request, store, "containers:ssh", repo);
  if (person instanceof Response) return person;
  const prepared = await prepare(store, repo, container);
  if (prepared instanceof Response) return prepared;
  console.log(JSON.stringify({ operator: person.login, repo, container, instance: name, state: lease ? "shell renewed" : "shell" }));
  return open(
    prepared.shell,
    {
      repo,
      container,
      name: name as string,
      ...(command !== undefined && { command: command as string[] }),
      ...(lease !== undefined && { lease: lease as string }),
      ...prepared.grant,
    },
  );
};

/** Has the deployer end a lease. */
const release = async (store: RouterStore, request: { repo: string; container: string; name: string; lease: string }) => {
  const end = store.deployer?.release?.bind(store.deployer);
  if (!end) return json(501, { error: "The hub's deployer can't release container instances." });
  try {
    await end(request);
    return json(200, { ok: true });
  } catch (error) {
    return json(502, { error: message(error) });
  }
};

/** `POST /admin/release`: ends a shell's lease. */
const releaseShell = async (request: Request, store: RouterStore) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  const { repo, container, name, lease } = body;
  if (typeof repo !== "string" || typeof container !== "string") return json(400, { error: "the body needs repo and container" });
  const bad = badName(name);
  if (bad) return json(400, { error: bad });
  if (!isLease(lease)) return json(400, { error: "the body needs lease" });
  const person = await authorize(request, store, "containers:ssh", repo);
  if (person instanceof Response) return person;
  return release(store, { repo, container, name: name as string, lease });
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
  const person = await authorize(request, store, "sessions:resume", record.repo);
  if (person instanceof Response) return person.status === 403 ? missing : person;
  return { record, person };
};

/** The container and instance of a resume's renewal or release, or the error. */
const leasePlace = (body: Record<string, unknown>) => {
  const { container, instance } = body;
  if (typeof container !== "string") return "the body needs container, as the resume answered it";
  const bad = badName(instance);
  return bad ? `${bad}, as the resume answered it` : { container, instance: instance as string };
};

/** `POST /admin/sessions/<id>/resume`: opens the agent's interactive interface on its session. */
const resume = async (request: Request, store: RouterStore, id: string) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (body.lease !== undefined && !isLease(body.lease)) return json(400, { error: "lease isn't a lease" });
  // A renewal goes to the instance that the lease was opened on.
  const held = body.lease === undefined ? undefined : leasePlace(body);
  if (typeof held === "string") return json(400, { error: held });
  const found = await sessionFor(request, store, id);
  if (found instanceof Response) return found;
  const { record, person } = found;
  if (!record.runtimeSession) {
    return json(409, { error: `The session ${id} has no runtime session yet. Its runs haven't reported one.` });
  }
  const { container, instance } = held ?? record;
  const prepared = await prepare(store, record.repo, container);
  if (prepared instanceof Response) return prepared;
  const agent = prepared.outpost.agents[record.agent];
  if (!agent) return json(404, { error: `The outpost of ${record.repo} no longer has the agent ${record.agent}.` });
  console.log(JSON.stringify({ operator: person.login, session: id, state: body.lease ? "resume renewed" : "resume" }));
  return open(
    prepared.shell,
    {
      repo: record.repo,
      container,
      name: instance,
      session: { conversation: record.conversation, agent: { ...agent, id: record.agent }, runtimeSession: record.runtimeSession },
      ...(body.lease !== undefined && { lease: body.lease as string }),
      ...prepared.grant,
    },
    { container, instance } satisfies Omit<ResumeAccess, keyof ShellAccess>,
  );
};

/** `POST /admin/sessions/<id>/release`: ends a resume's lease, which saves the session. */
const releaseSession = async (request: Request, store: RouterStore, id: string) => {
  const body = await readBody(request);
  if (body instanceof Response) return body;
  if (!isLease(body.lease)) return json(400, { error: "the body needs lease" });
  const held = leasePlace(body);
  if (typeof held === "string") return json(400, { error: held });
  const found = await sessionFor(request, store, id);
  if (found instanceof Response) return found;
  const { record } = found;
  return release(store, { repo: record.repo, container: held.container, name: held.instance, lease: body.lease });
};

/**
 * The routes under `/admin/` that `factory container ssh` and `factory
 * container resume` call, or undefined for another route. `route` is the
 * path after `/admin/`. Each takes the admin session as `authorization:
 * Bearer <session>`, and answers JSON. An error is `{ error }`: 400 for a
 * bad request, 401 without a good session, 403 without the permission, 404
 * for a repo, container or session that the hub doesn't have, 409 for a
 * session with no runtime session yet, 410 for a renewal of a lease that
 * the instance no longer has, 501 if the hub's deployer can't open shells,
 * and 502 if the deployer or the platform failed. A session that the
 * person may not resume answers 404, as an unknown one does. A shell or
 * resume that the instance refuses passes on its 409 or 422.
 *
 * GET  serves?repo=<owner/name>                     → ServesResult     signed in, and either below
 * GET  instances?repo=<owner/name>[&container=<id>] → InstancesResult  containers:ssh
 * POST shell                    ShellRequest*       → ShellAccess      containers:ssh
 * POST release                  ReleaseRequest      → { ok: true }     containers:ssh
 * GET  sessions?repo=<owner/name>                   → SessionsResult   sessions:resume
 * GET  sessions/<id>                                → SessionInfo      sessions:resume
 * POST sessions/<id>/resume     {} or ResumeLease   → ResumeAccess     sessions:resume
 * POST sessions/<id>/release    ResumeLease         → { ok: true }     sessions:resume
 *
 * *Only `repo`, `container`, `name`, `command` and `lease`. The router adds
 * the rest.
 *
 * A shell or resume answer gives a lease. The CLI asks again with the lease
 * before `leaseMs` have passed, for as long as it is connected, and releases
 * it when it disconnects.
 */
export const containerRoutes = (request: Request, route: string, store: RouterStore): Promise<Response> | undefined => {
  const url = new URL(request.url);
  const { method } = request;
  if (method === "GET" && route === "serves") {
    return serves(request, url, store);
  }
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
