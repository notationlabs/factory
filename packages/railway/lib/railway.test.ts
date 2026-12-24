import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { ResourceNotFoundError } from "@notation/resource";
import {
  createProject,
  createProjectToken,
  createService,
  deleteProject,
  deleteService,
  deleteSharedVariable,
  findSharedVariable,
  getProject,
  getProjectToken,
  getService,
  putSealedVariable,
  putSharedVariable,
  railwayRetry,
  sealWait,
  updateService,
} from "./railway.ts";

type Call = { name: string; variables: any; headers: Headers };
type Variable = { name: string; serviceId: string | null; isSealed: boolean; updatedAt: string; value: string };

const edges = <T>(items: T[]) => ({ edges: items.map((node) => ({ node })) });
const realFetch = globalThis.fetch;
const env = { projectId: "p1", environmentId: "e1" };

let calls: Call[];
let project: { deletedAt: string | null } | undefined;
let services: Map<string, { name: string; domains: { id: string; domain: string }[] }>;
let volumes: { serviceId: string; volumeId: string }[];
let variables: Variable[];
let deployed: string[];
let clock: number;
/** Answers a call in the fake's place, by the operation's name. */
let override: Record<string, (() => Response | undefined) | undefined>;

const notFound = (what: string) => {
  throw new Error(`${what} not found`);
};

const put = (name: string, serviceId: string | null, value: string, sealed?: boolean) => {
  const found = variables.find((v) => v.name === name && v.serviceId === serviceId);
  if (found) Object.assign(found, { value, updatedAt: String(++clock), isSealed: sealed ?? found.isSealed });
  else variables.push({ name, serviceId, value, isSealed: sealed ?? false, updatedAt: String(++clock) });
};

/** Railway's API for one project, in memory, by the operation's name. */
const operations: Record<string, (v: any, headers: Headers) => unknown> = {
  createProject: () => ((project = { deletedAt: null }), { projectCreate: operations.project!({}, new Headers()) && projectNode() }),
  project: () => ({ project: project ? projectNode() : notFound("Project") }),
  deleteProject: () => (project ? ((project = undefined), { projectDelete: true }) : notFound("Project")),
  createProjectToken: () => ({ projectTokenCreate: "token-value" }),
  projectToken: (_v, headers) => (assert.equal(headers.get("project-access-token"), "token-value"), { projectToken: { id: "t1" } }),
  projectTokens: ({ after }) => ({
    projectTokens: after ? { ...edges([{ id: "t1" }]), pageInfo: { hasNextPage: false } } : { ...edges([{ id: "t0" }]), pageInfo: { hasNextPage: true, endCursor: "t0" } },
  }),
  createService: ({ input }) => (services.set("s1", { name: input.name, domains: [] }), { serviceCreate: { id: "s1" } }),
  createVolume: ({ input }) => (volumes.push({ serviceId: input.serviceId, volumeId: "v1" }), { volumeCreate: { id: "v1" } }),
  updateService: () => ({ serviceInstanceUpdate: true }),
  service: ({ serviceId }) => {
    const service = services.get(serviceId) ?? notFound("ServiceInstance");
    return { serviceInstance: { serviceName: service!.name, deletedAt: null, domains: { serviceDomains: service!.domains } } };
  },
  createDomain: ({ input }) => (services.get(input.serviceId)!.domains.push({ id: "d1", domain: "hub.up.railway.app" }), { serviceDomainCreate: { id: "d1" } }),
  deleteDomain: ({ id }) => {
    for (const service of services.values()) service.domains = service.domains.filter((d) => d.id !== id);
    return { serviceDomainDelete: true };
  },
  setVariables: ({ input }) => {
    if (input.replace) variables = variables.filter((v) => v.serviceId !== input.serviceId || v.name in input.variables);
    for (const [name, value] of Object.entries<string>(input.variables)) put(name, input.serviceId, value);
    return { variableCollectionUpsert: true };
  },
  deployService: ({ serviceId }) => (deployed.push(serviceId), { serviceInstanceDeployV2: "deployment" }),
  volumes: () => ({ environment: { volumeInstances: edges(volumes) } }),
  deleteVolume: ({ volumeId }) => ((volumes = volumes.filter((v) => v.volumeId !== volumeId)), { volumeDelete: true }),
  deleteService: ({ id }) => (services.delete(id) ? { serviceDelete: true } : notFound("Service")),
  variables: () => ({ environment: { variables: edges(variables.map(({ value: _, ...v }) => v)) } }),
  sealVariable: ({ patch }) => {
    // Railway applies a patch in the background.
    setTimeout(() => {
      for (const [name, { value, isSealed }] of Object.entries<any>(patch.sharedVariables)) put(name, null, value, isSealed);
    }, 5);
    return { environmentPatchCommit: "patch" };
  },
  putVariable: ({ input }) => (put(input.name, input.serviceId ?? null, input.value), { variableUpsert: true }),
  deleteVariable: ({ input }) => {
    variables = variables.filter((v) => v.name !== input.name || v.serviceId !== null);
    return { variableDelete: true };
  },
};
const projectNode = () => ({ id: "p1", name: "hub", ...project, primaryEnvironmentId: null, environments: edges([{ id: "e1" }]) });

beforeEach(() => {
  calls = [];
  project = undefined;
  services = new Map();
  volumes = [];
  variables = [];
  deployed = [];
  clock = 0;
  override = {};
  railwayRetry.delays = [0, 0];
  Object.assign(sealWait, { poll: 1, timeout: 5000 });
  process.env.RAILWAY_API_TOKEN = "account-token";
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const { query, variables: input } = JSON.parse(String(init.body)) as { query: string; variables: any };
    const name = query.match(/(?:query|mutation) (\w+)/)![1]!;
    const headers = new Headers(init.headers);
    calls.push({ name, variables: input, headers });
    const instead = override[name]?.();
    if (instead) return instead;
    try {
      return Response.json({ data: operations[name]!(input, headers) });
    } catch (error) {
      return Response.json({ errors: [{ message: (error as Error).message }], data: null });
    }
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.RAILWAY_API_TOKEN;
});

const called = (name: string) => calls.filter((call) => call.name === name);

test("a project is created with its environment, and one that's gone is reported as not found", async () => {
  assert.deepEqual(await createProject({ name: "hub" }), { id: "p1", environmentId: "e1" });
  assert.equal(calls[0]!.headers.get("authorization"), "Bearer account-token");
  assert.deepEqual(await getProject({ id: "p1" }), { id: "p1", name: "hub", environmentId: "e1" });
  project!.deletedAt = "2026-12-24";
  await assert.rejects(getProject({ id: "p1" }), ResourceNotFoundError);
  await deleteProject({ id: "p1" });
  await deleteProject({ id: "p1" });
  await assert.rejects(getProject({ id: "p1" }), ResourceNotFoundError);
});

test("a project token's ID comes from the token itself, and is found on any page of the project's tokens", async () => {
  assert.deepEqual(await createProjectToken({ ...env, name: "deployer" }), { id: "t1", value: "token-value" });
  await getProjectToken({ projectId: "p1", id: "t1" });
  await assert.rejects(getProjectToken({ projectId: "p1", id: "t9" }), ResourceNotFoundError);
});

test("a public service gets a volume, a domain and its variables, and is deployed once it has an image", async () => {
  const key = { ...env, id: "s1" };
  const { id, Url } = await createService({ ...env, name: "router", public: true, volume: "/data", vars: { A: "1", B: "${{shared.KEY}}" } });
  assert.deepEqual([id, Url], ["s1", "https://hub.up.railway.app"]);
  assert.equal(volumes.length, 1);
  assert.deepEqual(deployed, []);

  await updateService(key, { image: "router:2", vars: { B: "2" } });
  assert.deepEqual(variables.map(({ name, value }) => [name, value]), [["B", "2"]]);
  assert.deepEqual(deployed, ["s1"]);
  assert.deepEqual(called("updateService").at(-1)!.variables.input, { sleepApplication: false, source: { image: "router:2" } });
  assert.deepEqual(await getService(key), { Url: "http://router.railway.internal" });
});

test("deleting a service deletes its volume, and another service's stays", async () => {
  await createService({ ...env, name: "router", volume: "/data" });
  volumes.push({ serviceId: "other", volumeId: "v2" });
  await deleteService({ ...env, id: "s1" });
  assert.deepEqual(volumes.map((v) => v.volumeId), ["v2"]);
  assert.equal(services.size, 0);
  await deleteService({ ...env, id: "s1" });
});

test("a service whose domain can't be created is deleted again", async () => {
  override.createDomain = () => Response.json({ errors: [{ message: "Not Authorized" }] });
  await assert.rejects(createService({ ...env, name: "router", public: true, volume: "/data" }), /createDomain failed: Not Authorized/);
  assert.equal(services.size, 0);
  assert.equal(volumes.length, 0);
});

test("a secret is written only sealed, and the write resolves once Railway has applied it", async () => {
  const key = { ...env, name: "KEY" };
  for (const value of ["one", "two"]) {
    await putSealedVariable(key, value);
    assert.deepEqual(variables.map((v) => [v.value, v.isSealed]), [[value, true]]);
  }
  assert.deepEqual(called("sealVariable")[0]!.variables.patch, { sharedVariables: { KEY: { value: "one", isSealed: true } } });
  assert.equal(called("putVariable").length, 0);
  assert.equal((await findSharedVariable(key))?.isSealed, true);
  await deleteSharedVariable(key);
  assert.equal(await findSharedVariable(key), undefined);
});

test("a write that Railway never seals fails, and its error doesn't hold the value", async () => {
  sealWait.timeout = 20;
  override.sealVariable = () => Response.json({ data: { environmentPatchCommit: "patch" } });
  await assert.rejects(putSealedVariable({ ...env, name: "KEY" }, "s3cret"), (error: Error) => /didn't seal/.test(error.message) && !error.message.includes("s3cret"));
});

test("a service's own variable isn't taken for a shared one of the same name", async () => {
  put("KEY", "s1", "own");
  assert.equal(await findSharedVariable({ ...env, name: "KEY" }), undefined);
  await putSharedVariable({ ...env, name: "KEY" }, "{}");
  assert.equal((await findSharedVariable({ ...env, name: "KEY" }))?.serviceId, null);
});

test("a read is sent again after a failure, and a change isn't", async () => {
  project = { deletedAt: null };
  let failures = 2;
  const fail = () => (failures-- > 0 ? new Response("busy", { status: 503 }) : undefined);
  override.project = fail;
  await getProject({ id: "p1" });
  assert.equal(called("project").length, 3);
  failures = 1;
  override.deleteProject = fail;
  await assert.rejects(deleteProject({ id: "p1" }), /answered 503/);
  assert.equal(called("deleteProject").length, 1);
});
