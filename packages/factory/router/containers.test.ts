import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReleaseRequest, ShellRequest } from "../contracts/hub.ts";
import type { OutpostConfig } from "../contracts/outpost.ts";
import { signSession } from "./admin.ts";
import type { RemoteChannel } from "./channel.ts";
import { handle, type RemoteDeployer, type RouterStore } from "./handle.ts";
import type { SessionRecord } from "./sessions.ts";

const ROOT_KEY = "root";

const outpost: OutpostConfig = {
  channels: {},
  containers: { dev: { runtimes: ["claude"], policies: ["code"], files: { "~/.npmrc": "npmrc" } } },
  policies: { code: { provider: "fake", permissions: { contents: "write" } } },
  agents: { coder: { runtime: "claude", model: "claude-opus-5-5" } },
  triggers: {},
};

// A role's `who` lists the logins that match it.
const channel = {
  token: async (repo: string, permissions: unknown) => `token:${repo}:${JSON.stringify(permissions)}`,
  matchRole: async (who: unknown, person: { login: string }, _repos: string[]) => ({
    all: (who as { logins: string[] }).logins.includes(person.login),
    repos: [],
  }),
} as unknown as RemoteChannel;

type Calls = { shell: ShellRequest[]; release: ReleaseRequest[]; instances: [string, string][] };

const deployer = (calls: Calls, fail?: string): RemoteDeployer => ({
  deploy: async () => ({ state: "deployed", at: "now" }),
  remove: async () => {},
  worktree: async () => undefined,
  run: async () => "queued",
  instances: async (repo, container) => {
    calls.instances.push([repo, container]);
    return [{ repo, container, name: "worktree:issue-1", running: true }];
  },
  shell: async (request) => {
    if (fail) throw new Error(fail);
    calls.shell.push(request);
    if (request.lease === "gone") return "lapsed";
    if (request.name === "worktree:busy") return { refused: 409, error: "A run is in progress in this worktree." };
    return { argv: ["ssh", "instance"], lease: request.lease ?? "l1", leaseMs: 1000 };
  },
  release: async (request) => void calls.release.push(request),
});

const session: SessionRecord = {
  id: "k7m2q9",
  repo: "acme/api",
  conversation: "github:acme/api#1",
  agent: "coder",
  container: "dev",
  instance: "worktree:issue-1",
  runtimeSession: "s-1",
  at: 2000,
};

const store = (over: Partial<RouterStore> = {}) => {
  const calls: Calls = { shell: [], release: [], instances: [] };
  const sessions = new Map<string, SessionRecord>([[session.id, session], ["new1", { ...session, id: "new1", runtimeSession: undefined, at: 3000 }]]);
  const s: RouterStore = {
    config: {
      connections: { "github/main": { provider: "github", source: "1", credentials: {}, channel: "CHANNEL" } },
      codeHost: { provider: "fake", connection: "main", allow: [{ owner: "acme" }] },
      operators: {
        provider: "github",
        connection: "main",
        roles: {
          maintainers: { who: { logins: ["alice"] }, can: ["containers:ssh", "sessions:resume"] },
          contributors: { who: { logins: ["bob"] }, can: ["sessions:resume"] },
        },
      },
    },
    channel: () => channel,
    outpost: async (repo) => (repo === "acme/api" ? outpost : undefined),
    rootKey: async () => ROOT_KEY,
    inbox: {} as RouterStore["inbox"],
    deployer: deployer(calls),
    sessions: {
      get: async (id) => sessions.get(id),
      put: async (record) => void sessions.set(record.id, record),
      list: async (repo) => [...sessions.values()].filter((r) => r.repo === repo),
    },
    ...over,
  };
  // The code host's connection and the sign-in's connection share the fake channel.
  s.config.connections!["fake/main"] = { provider: "fake", source: "1", credentials: {}, channel: "CHANNEL" };
  return { s, calls };
};

const call = async (s: RouterStore, method: string, path: string, { login, body }: { login?: string; body?: unknown } = {}) => {
  const session = login && (await signSession(ROOT_KEY, { login, id: "1", expires: Date.now() + 60_000 }));
  const response = await handle(
    new Request(`https://router.test${path}`, {
      method,
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(session && { headers: { authorization: `Bearer ${session}` } }),
    }),
    s,
  );
  const text = await response.text();
  return { status: response.status, body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
};

test("a person with containers:ssh or sessions:resume can ask whether the hub serves a repo, and which containers it has", async () => {
  const { s } = store();
  for (const login of ["alice", "bob"]) {
    assert.deepEqual((await call(s, "GET", "/admin/serves?repo=acme/api", { login })).body, {
      repo: "acme/api",
      serves: true,
      containers: ["dev"],
    });
  }
  assert.equal((await call(s, "GET", "/admin/serves?repo=acme/web", { login: "alice" })).body.serves, false);
  assert.equal((await call(s, "GET", "/admin/serves?repo=acme/api")).status, 401);
});

test("the hub doesn't say it serves a repo to a person whom no role lets connect", async () => {
  const { s } = store();
  assert.deepEqual((await call(s, "GET", "/admin/serves?repo=acme/api", { login: "mallory" })).body, {
    repo: "acme/api",
    serves: false,
    containers: [],
  });
});

test("a role whose check fails doesn't stop another role from allowing the person", async () => {
  const { s } = store({
    channel: () =>
      ({
        ...channel,
        matchRole: async (who: unknown, person: { login: string }) => {
          if ((who as { logins: string[] }).logins.includes("alice")) throw new Error("GitHub is down");
          return { all: (who as { logins: string[] }).logins.includes(person.login), repos: [] };
        },
      }) as unknown as RemoteChannel,
  });
  assert.equal((await call(s, "GET", "/admin/sessions?repo=acme/api", { login: "bob" })).status, 200);
  const failed = await call(s, "GET", "/admin/sessions?repo=acme/api", { login: "alice" });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /GitHub is down/);
});

test("the hub doesn't say it serves a repo where no role grants containers:ssh or sessions:resume", async () => {
  const { s } = store();
  s.config.operators!.roles = { admins: { who: { logins: ["alice"] }, can: ["deploys:read"] } };
  assert.deepEqual((await call(s, "GET", "/admin/serves?repo=acme/api", { login: "alice" })).body, {
    repo: "acme/api",
    serves: false,
    containers: [],
  });
});

test("listing instances needs containers:ssh on the repo, and lists each container's without one named", async () => {
  const { s, calls } = store();
  const listed = await call(s, "GET", "/admin/instances?repo=acme/api", { login: "alice" });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.instances, [{ repo: "acme/api", container: "dev", name: "worktree:issue-1", running: true }]);
  assert.deepEqual(calls.instances, [["acme/api", "dev"]]);
  assert.equal((await call(s, "GET", "/admin/instances?repo=acme/api", { login: "bob" })).status, 403);
  assert.equal((await call(s, "GET", "/admin/instances?repo=acme/api&container=ci", { login: "alice" })).status, 404);
});

test("a shell needs containers:ssh, and the deployer gets the container's runtimes, files and new tokens", async () => {
  const { s, calls } = store();
  const body = { repo: "acme/api", container: "dev", name: "worktree:issue-1", command: ["ls", "-la"] };
  assert.equal((await call(s, "POST", "/admin/shell", { login: "bob", body })).status, 403);
  const opened = await call(s, "POST", "/admin/shell", { login: "alice", body });
  assert.deepEqual(opened.body, { argv: ["ssh", "instance"], lease: "l1", leaseMs: 1000 });
  assert.deepEqual(calls.shell, [
    {
      ...body,
      runtimes: ["claude"],
      files: { "~/.npmrc": "npmrc" },
      tokens: [{ policy: "code", repo: "acme/api", token: 'token:acme/api:{"contents":"write"}' }],
      cloneToken: 'token:acme/api:{"contents":"read"}',
    },
  ]);
  await call(s, "POST", "/admin/shell", { login: "alice", body: { ...body, lease: "l1" } });
  assert.equal((calls.shell[1] as ShellRequest).lease, "l1");
  assert.equal((await call(s, "POST", "/admin/shell", { login: "alice", body: { ...body, lease: "gone" } })).status, 410);

  const released = await call(s, "POST", "/admin/release", { login: "alice", body: { ...body, lease: "l1" } });
  assert.deepEqual(released.body, { ok: true });
  assert.deepEqual(calls.release, [{ repo: "acme/api", container: "dev", name: "worktree:issue-1", lease: "l1" }]);
});

test("a shell request with a bad instance name, command or container is refused before the deployer is called", async () => {
  const { s, calls } = store();
  const base = { repo: "acme/api", container: "dev", name: "worktree:issue-1" };
  assert.equal((await call(s, "POST", "/admin/shell", { login: "alice", body: { ...base, name: "issue-1" } })).status, 400);
  assert.equal((await call(s, "POST", "/admin/shell", { login: "alice", body: { ...base, name: "worktree:../x" } })).status, 400);
  assert.equal((await call(s, "POST", "/admin/shell", { login: "alice", body: { ...base, command: "ls" } })).status, 400);
  assert.equal((await call(s, "POST", "/admin/shell", { login: "alice", body: { ...base, container: "ci" } })).status, 404);
  assert.deepEqual(calls.shell, []);
});

test("a deployer's failure is a 502 with its message, and a deployer without shells is a 501", async () => {
  const calls: Calls = { shell: [], release: [], instances: [] };
  const failing = store({ deployer: deployer(calls, "The container dev is already running its maximum of 5 instances.") }).s;
  const body = { repo: "acme/api", container: "dev", name: "scratch:github:acme/api#1" };
  const failed = await call(failing, "POST", "/admin/shell", { login: "alice", body });
  assert.equal(failed.status, 502);
  assert.match(failed.body.error, /maximum of 5 instances/);
  const plain = store({ deployer: { ...deployer(calls), shell: undefined } }).s;
  assert.equal((await call(plain, "POST", "/admin/shell", { login: "alice", body })).status, 501);
});

test("an instance's refusal passes on its status", async () => {
  const { s } = store();
  const body = { repo: "acme/api", container: "dev", name: "worktree:busy" };
  assert.deepEqual(await call(s, "POST", "/admin/shell", { login: "alice", body }), {
    status: 409,
    body: { error: "A run is in progress in this worktree." },
  });
});

test("a person with sessions:resume lists the repo's sessions, newest first, and resolves one, with its URL", async () => {
  const { s } = store();
  const listed = await call(s, "GET", "/admin/sessions?repo=acme/api", { login: "bob" });
  assert.deepEqual(
    listed.body.sessions.map((r: { id: string; resumable: boolean; url: string }) => [r.id, r.resumable, r.url]),
    [
      ["new1", false, "https://router.test/s/new1"],
      ["k7m2q9", true, "https://router.test/s/k7m2q9"],
    ],
  );
  const one = await call(s, "GET", "/admin/sessions/k7m2q9", { login: "bob" });
  assert.equal(one.body.instance, "worktree:issue-1");
  // A session that the person may not resume looks the same as one that doesn't exist.
  const hidden = await call(s, "GET", "/admin/sessions/k7m2q9", { login: "mallory" });
  const unknown = await call(s, "GET", "/admin/sessions/nope00", { login: "mallory" });
  assert.equal(hidden.status, 404);
  assert.deepEqual(hidden.body, { error: "The hub has no session k7m2q9 that you may resume." });
  assert.equal(unknown.status, 404);
  assert.equal((await call(s, "GET", "/admin/sessions/nope00")).status, 401);
  assert.equal((await call(s, "GET", "/admin/sessions/%E0%A4%A", { login: "bob" })).status, 404);
});

test("resuming a session hands the deployer the session's instance, agent and runtime session, and releasing ends its lease", async () => {
  const { s, calls } = store();
  const opened = await call(s, "POST", "/admin/sessions/k7m2q9/resume", { login: "bob", body: {} });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.body, { argv: ["ssh", "instance"], lease: "l1", leaseMs: 1000, container: "dev", instance: "worktree:issue-1" });
  const { repo, container, name, session } = calls.shell[0]!;
  assert.deepEqual(
    { repo, container, name, session },
    {
      repo: "acme/api",
      container: "dev",
      name: "worktree:issue-1",
      session: {
        conversation: "github:acme/api#1",
        agent: { id: "coder", runtime: "claude", model: "claude-opus-5-5" },
        runtimeSession: "s-1",
      },
    },
  );

  const held = { lease: "l1", container: "dev", instance: "worktree:issue-1" };
  assert.equal((await call(s, "POST", "/admin/sessions/k7m2q9/release", { login: "bob", body: held })).status, 200);
  assert.deepEqual(calls.release, [{ repo: "acme/api", container: "dev", name: "worktree:issue-1", lease: "l1" }]);
  assert.equal((await call(s, "POST", "/admin/sessions/k7m2q9/release", { login: "bob", body: { lease: "l1" } })).status, 400);
  assert.equal((await call(s, "POST", "/admin/sessions/k7m2q9/resume", { login: "mallory", body: {} })).status, 404);
});

test("a resume's renewal and release go to the instance that the lease was opened on, after the session moves", async () => {
  const { s, calls } = store();
  await call(s, "POST", "/admin/sessions/k7m2q9/resume", { login: "bob", body: {} });
  await s.sessions!.put({ ...session, instance: "worktree:issue-2" });
  const held = { lease: "l1", container: "dev", instance: "worktree:issue-1" };
  assert.equal((await call(s, "POST", "/admin/sessions/k7m2q9/resume", { login: "bob", body: held })).status, 200);
  assert.equal(calls.shell[1]!.name, "worktree:issue-1");
  assert.equal(calls.shell[1]!.lease, "l1");
  await call(s, "POST", "/admin/sessions/k7m2q9/release", { login: "bob", body: held });
  assert.equal(calls.release[0]!.name, "worktree:issue-1");
});

test("a session whose runs haven't reported a runtime session can't be resumed yet", async () => {
  const { s, calls } = store();
  const result = await call(s, "POST", "/admin/sessions/new1/resume", { login: "bob", body: {} });
  assert.equal(result.status, 409);
  assert.deepEqual(calls.shell, []);
});

test("a session's page tells a browser how to resume it, without saying whether the session exists", async () => {
  const { s } = store();
  const found = await call(s, "GET", "/s/k7m2q9");
  assert.equal(found.status, 200);
  assert.match(found.body, /factory container resume https:\/\/router\.test\/s\/k7m2q9/);
  const unknown = await call(s, "GET", "/s/zzzzzz");
  assert.equal(unknown.status, 200);
  assert.match(unknown.body, /factory container resume https:\/\/router\.test\/s\/zzzzzz/);
  assert.equal((await call(s, "GET", "/s/a%3Brm")).status, 404);
});
