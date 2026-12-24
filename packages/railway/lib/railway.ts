import { ResourceNotFoundError } from "@notation/resource";

const API = "https://backboard.railway.com/graphql/v2";

/** How long the client waits before each retry of a read. Tests empty the waits. */
export const railwayRetry = { delays: [500, 2000, 5000] };

/** How often, and for how long, `putSealedVariable` checks that Railway has applied a change. */
export const sealWait = { poll: 1000, timeout: 60_000 };

const apiToken = () => {
  const token = process.env.RAILWAY_API_TOKEN;
  if (!token) throw new Error("Deploying to Railway needs RAILWAY_API_TOKEN, an account or workspace token.");
  return token;
};

type Answer<T> = { data?: T | null; errors?: { message: string; extensions?: { code?: string } }[] };

/**
 * Runs a query. Railway answers most failures with status 200 and `errors`.
 * Only a query is sent again after a failure, since Railway may have done
 * what a mutation asked before the failure.
 */
const railway = async <T>(
  query: string,
  variables: Record<string, unknown>,
  auth: Record<string, string> = { Authorization: `Bearer ${apiToken()}` },
): Promise<T> => {
  const name = query.match(/(?:query|mutation) (\w+)/)![1];
  const send = () =>
    fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth },
      body: JSON.stringify({ query, variables }),
    });
  const repeatable = query.trimStart().startsWith("query");
  for (let attempt = 0; ; attempt++) {
    const delay = repeatable ? railwayRetry.delays[attempt] : undefined;
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      if (delay === undefined) throw error;
      await sleep(delay);
      continue;
    }
    if (delay !== undefined && (response.status === 429 || response.status >= 500)) {
      await response.body?.cancel();
      await sleep(Math.max(delay, 1000 * (Number(response.headers.get("retry-after")) || 0)));
      continue;
    }
    const text = await response.text();
    let answer: Answer<T> = {};
    try {
      answer = JSON.parse(text);
    } catch {
      // A proxy's error page isn't JSON. The status says enough.
    }
    if (answer.errors?.length) {
      const message = answer.errors.map((error) => error.message).join("; ");
      if (/not found/i.test(message)) throw new ResourceNotFoundError(`Railway's ${name}: ${message}`);
      throw new Error(`Railway's ${name} failed: ${message}`);
    }
    if (!response.ok || !answer.data) throw new Error(`Railway's ${name} answered ${response.status}.`);
    return answer.data;
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Edges<T> = { edges: { node: T }[] };
const nodes = <T>({ edges }: Edges<T>) => edges.map(({ node }) => node);

/** Runs a delete, and takes a resource that's gone already as deleted. */
const gone = async (remove: Promise<unknown>) => {
  try {
    await remove;
  } catch (error) {
    if (!(error instanceof ResourceNotFoundError)) throw error;
  }
};

type ProjectNode = { id: string; name: string; deletedAt: string | null; primaryEnvironmentId: string | null; environments: Edges<{ id: string }> };

const PROJECT = "id name deletedAt primaryEnvironmentId environments { edges { node { id } } }";

const projectOf = ({ id, name, primaryEnvironmentId, environments }: ProjectNode) => {
  const environmentId = primaryEnvironmentId ?? nodes(environments)[0]?.id;
  if (!environmentId) throw new Error(`The Railway project ${name} has no environment.`);
  return { id, name, environmentId };
};

/** Creates a project in the workspace `RAILWAY_WORKSPACE_ID`, or in the token's default workspace. */
export const createProject = async ({ name }: { name: string }): Promise<{ id: string; environmentId: string }> => {
  const workspaceId = process.env.RAILWAY_WORKSPACE_ID;
  const { projectCreate } = await railway<{ projectCreate: ProjectNode }>(
    `mutation createProject($input: ProjectCreateInput!) { projectCreate(input: $input) { ${PROJECT} } }`,
    { input: { name, defaultEnvironmentName: "production", ...(workspaceId && { workspaceId }) } },
  );
  const { id, environmentId } = projectOf(projectCreate);
  return { id, environmentId };
};

export const getProject = async ({ id }: { id: string }): Promise<{ id: string; name: string; environmentId: string }> => {
  const { project } = await railway<{ project: ProjectNode }>(`query project($id: String!) { project(id: $id) { ${PROJECT} } }`, { id });
  if (project.deletedAt) throw new ResourceNotFoundError(`The Railway project ${id} is deleted.`);
  return projectOf(project);
};

export const deleteProject = ({ id }: { id: string }) =>
  gone(railway("mutation deleteProject($id: String!) { projectDelete(id: $id) }", { id }));

/** Creates a project token. Railway answers only its value, so the token itself is asked for its ID. */
export const createProjectToken = async (input: {
  projectId: string;
  environmentId: string;
  name: string;
}): Promise<{ id: string; value: string }> => {
  const { projectTokenCreate: value } = await railway<{ projectTokenCreate: string }>(
    "mutation createProjectToken($input: ProjectTokenCreateInput!) { projectTokenCreate(input: $input) }",
    { input },
  );
  const { projectToken } = await railway<{ projectToken: { id: string } }>("query projectToken { projectToken { id } }", {}, { "Project-Access-Token": value });
  return { id: projectToken.id, value };
};

export const getProjectToken = async ({ projectId, id }: { projectId: string; id: string }): Promise<void> => {
  let after: string | null = null;
  do {
    const { projectTokens }: { projectTokens: Edges<{ id: string }> & { pageInfo: { hasNextPage: boolean; endCursor: string | null } } } = await railway(
      `query projectTokens($projectId: String!, $after: String) {
        projectTokens(projectId: $projectId, first: 100, after: $after) { edges { node { id } } pageInfo { hasNextPage endCursor } }
      }`,
      { projectId, after },
    );
    if (nodes(projectTokens).some((token) => token.id === id)) return;
    after = projectTokens.pageInfo.hasNextPage ? projectTokens.pageInfo.endCursor : null;
  } while (after);
  throw new ResourceNotFoundError(`The Railway project ${projectId} has no token ${id}.`);
};

export const deleteProjectToken = ({ id }: { id: string }) =>
  gone(railway("mutation deleteProjectToken($id: String!) { projectTokenDelete(id: $id) }", { id }));

export type ServiceKey = { projectId: string; environmentId: string; id: string };

export type ServiceSettings = {
  image?: string;
  public?: boolean;
  sleep?: boolean;
  vars?: Record<string, string>;
};

type NewService = ServiceSettings & { projectId: string; environmentId: string; name: string; volume?: string };

/** Creates a service, with its volume, domain and variables. If a part fails, it deletes the rest. */
export const createService = async (params: NewService): Promise<{ id: string; Url: string }> => {
  const { projectId, environmentId, name, volume } = params;
  const { serviceCreate } = await railway<{ serviceCreate: { id: string } }>(
    "mutation createService($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }",
    { input: { projectId, environmentId, name } },
  );
  const key = { projectId, environmentId, id: serviceCreate.id };
  try {
    if (volume !== undefined) {
      await railway("mutation createVolume($input: VolumeCreateInput!) { volumeCreate(input: $input) { id } }", {
        input: { projectId, environmentId, serviceId: key.id, mountPath: volume },
      });
    }
    await updateService(key, params);
    return { id: key.id, ...(await getService(key)) };
  } catch (error) {
    await deleteService(key).catch((cleanup: unknown) => {
      console.error(`Delete the Railway service ${name} (${key.id}) by hand, since deleting it failed: ${cleanup}`);
    });
    throw error;
  }
};

type ServiceInstance = {
  serviceName: string;
  deletedAt: string | null;
  domains: { serviceDomains: { id: string; domain: string }[] };
};

const readService = async ({ id: serviceId, environmentId }: ServiceKey) => {
  const { serviceInstance } = await railway<{ serviceInstance: ServiceInstance }>(
    `query service($serviceId: String!, $environmentId: String!) {
      serviceInstance(serviceId: $serviceId, environmentId: $environmentId) {
        serviceName deletedAt domains { serviceDomains { id domain } }
      }
    }`,
    { serviceId, environmentId },
  );
  if (serviceInstance.deletedAt) throw new ResourceNotFoundError(`The Railway service ${serviceId} is deleted.`);
  return serviceInstance;
};

/** The service's public URL, or its URL on the project's private network if it has no domain. */
export const getService = async (key: ServiceKey): Promise<{ Url: string }> => {
  const { serviceName, domains } = await readService(key);
  const [domain] = domains.serviceDomains;
  return { Url: domain ? `https://${domain.domain}` : `http://${serviceName}.railway.internal` };
};

/**
 * Sets a service's image, sleep, domain and variables, and deploys it if it
 * has an image. Its variables become exactly `vars`.
 */
export const updateService = async (key: ServiceKey, { image, public: isPublic, sleep: sleepApplication = false, vars = {} }: ServiceSettings): Promise<void> => {
  const { projectId, environmentId, id: serviceId } = key;
  await railway(
    `mutation updateService($serviceId: String!, $environmentId: String!, $input: ServiceInstanceUpdateInput!) {
      serviceInstanceUpdate(serviceId: $serviceId, environmentId: $environmentId, input: $input)
    }`,
    { serviceId, environmentId, input: { sleepApplication, ...(image && { source: { image } }) } },
  );
  const { serviceDomains } = (await readService(key)).domains;
  if (isPublic && !serviceDomains.length) {
    await railway("mutation createDomain($input: ServiceDomainCreateInput!) { serviceDomainCreate(input: $input) { id } }", { input: { serviceId, environmentId } });
  }
  if (!isPublic) {
    for (const { id } of serviceDomains) await gone(railway("mutation deleteDomain($id: String!) { serviceDomainDelete(id: $id) }", { id }));
  }
  await railway("mutation setVariables($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }", {
    input: { projectId, environmentId, serviceId, variables: vars, replace: true, skipDeploys: true },
  });
  if (!image) return;
  await railway(
    "mutation deployService($serviceId: String!, $environmentId: String!) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId) }",
    { serviceId, environmentId },
  );
};

/** Deletes a service and its volumes, which Railway would keep. */
export const deleteService = async ({ environmentId, id }: ServiceKey): Promise<void> => {
  let volumes: string[] = [];
  await gone(
    (async () => {
      const { environment } = await railway<{ environment: { volumeInstances: Edges<{ serviceId: string | null; volumeId: string }> } }>(
        "query volumes($id: String!) { environment(id: $id) { volumeInstances { edges { node { serviceId volumeId } } } } }",
        { id: environmentId },
      );
      volumes = nodes(environment.volumeInstances).filter((volume) => volume.serviceId === id).map((volume) => volume.volumeId);
    })(),
  );
  // The volumes go first. Once the service is gone, a retry of this delete couldn't tell which volumes were its own.
  for (const volumeId of volumes) await gone(railway("mutation deleteVolume($volumeId: String!) { volumeDelete(volumeId: $volumeId) }", { volumeId }));
  await gone(railway("mutation deleteService($id: String!) { serviceDelete(id: $id) }", { id }));
};

/** A variable of a project's environment, which its services read as `${{shared.<name>}}`. */
export type SharedVariableKey = {
  projectId: string;
  environmentId: string;
  name: string;
};

type SharedVariable = { name: string; serviceId: string | null; isSealed: boolean; updatedAt: string };

/** Finds a shared variable by name. Railway never answers a sealed one's value. */
export const findSharedVariable = async ({ environmentId, name }: SharedVariableKey): Promise<SharedVariable | undefined> => {
  const { environment } = await railway<{ environment: { variables: Edges<SharedVariable> } }>(
    "query variables($id: String!) { environment(id: $id) { variables { edges { node { name serviceId isSealed updatedAt } } } } }",
    { id: environmentId },
  );
  return nodes(environment.variables).find((variable) => variable.name === name && variable.serviceId === null);
};

/**
 * Writes `value` as a sealed shared variable. `variableUpsert` can't seal a
 * variable, so this commits a patch of the environment, which Railway applies
 * in the background. Resolves once the variable has changed and is sealed.
 */
export const putSealedVariable = async (key: SharedVariableKey, value: string): Promise<void> => {
  const before = await findSharedVariable(key);
  await railway(
    `mutation sealVariable($environmentId: String!, $patch: EnvironmentConfig) {
      environmentPatchCommit(environmentId: $environmentId, patch: $patch)
    }`,
    { environmentId: key.environmentId, patch: { sharedVariables: { [key.name]: { value, isSealed: true } } } },
  );
  for (const deadline = Date.now() + sealWait.timeout; ; ) {
    const after = await findSharedVariable(key);
    if (after?.isSealed && after.updatedAt !== before?.updatedAt) return;
    if (Date.now() > deadline) throw new Error(`Railway didn't seal the shared variable ${key.name} in ${sealWait.timeout / 1000} seconds.`);
    await sleep(sealWait.poll);
  }
};

/** Writes `value` as a shared variable that anyone in the project can read. Railway deploys the services that reference it again. */
export const putSharedVariable = async (key: SharedVariableKey, value: string): Promise<void> => {
  await railway("mutation putVariable($input: VariableUpsertInput!) { variableUpsert(input: $input) }", { input: { ...key, value } });
};

export const deleteSharedVariable = (key: SharedVariableKey) =>
  gone(railway("mutation deleteVariable($input: VariableDeleteInput!) { variableDelete(input: $input) }", { input: key }));
