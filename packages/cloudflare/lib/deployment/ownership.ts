import { getRepo, type Repo } from "./artifacts.ts";
import { buildsFor, triggerFor } from "./builds.ts";
import { cloudflare, cloudflareList, cloudflareOrNone } from "./cloudflare-api.ts";
import { type Journal, type Outpost, outpostWorkerName, type Pins, type Target } from "./protocol.ts";

export type Identity = Outpost & Pins;
type Application = { id: string; name: string; durable_objects?: { namespace_id: string } };
type Binding = {
  name: string;
  type: string;
  text?: string;
  service?: string;
  entrypoint?: string;
  namespace_id?: string;
  class_name?: string;
  script_name?: string;
};

const placeholder = 'export default { fetch: () => new Response("building", { status: 503 }) };';
const account = (target: Target) => `/accounts/${target.accountId}`;
const scripts = (target: Target, worker: string) => `${account(target)}/workers/scripts/${worker}`;
const workers = (target: Target, id: string) => `${account(target)}/workers/workers/${encodeURIComponent(id)}`;
const service = (token: string, target: Target, worker: string) =>
  cloudflareOrNone<{ default_environment: { script: { tag: string } } }>(
    token, "GET", `${account(target)}/workers/services/${worker}`,
  );

const refuse = (worker: string, reason: string): never => {
  throw new Error(`Cannot verify ownership of ${worker}. ${reason}`);
};

export const checkName = async (target: Target, repo: string, { worker, container }: Outpost) => {
  if (!container || !/^[a-z0-9-]+$/.test(worker) || worker !== await outpostWorkerName(target, repo, container)) {
    refuse(worker, "The name does not match the hub, repo and container.");
  }
};

export const checkedRepo = (target: Target, worker: string, repo: Repo, expected?: string) => {
  const remote = `https://${target.accountId}.artifacts.cloudflare.net/git/${target.namespace}/${worker}.git`;
  if (!repo.id || (expected && repo.id !== expected) || repo.name !== worker || repo.remote !== remote) {
    refuse(worker, "The Artifacts repo ID, name or remote differs.");
  }
  return repo;
};

/** A placeholder has no bindings. Verify its only module before trusting a pending first build. */
const checkPlaceholder = async (token: string, target: Target, worker: string) => {
  const response = await fetch(`https://api.cloudflare.com/client/v4${scripts(target, worker)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) refuse(worker, "Could not read the placeholder.");
  if (response.headers.get("content-type")?.includes("multipart/form-data")) {
    const form = await response.formData();
    const parts = [...form].filter(([name]) => name !== "metadata");
    const part = form.get("placeholder.js");
    if (parts.length === 1 && part && (typeof part === "string" ? part : await part.text()) === placeholder) return;
  } else if (await response.text() === placeholder) return;
  refuse(worker, "The Worker has no Factory bindings and differs from the placeholder.");
};

export const createPlaceholder = async (token: string, target: Target, repo: string, identity: Identity, journal: Journal) => {
  const { worker } = identity;
  if (await service(token, target, worker)) refuse(worker, "A Worker already exists.");
  // A script PUT overwrites a namesake. Reserve the name with the create-only API first.
  await journal({ op: "pin", worker, pins: {}, creating: "worker" });
  const reserved = await cloudflare<{ name: string; id: string }>(token, "POST", `${account(target)}/workers/workers`, { name: worker });
  if (reserved.name !== worker || !reserved.id) refuse(worker, "Cloudflare did not reserve the Worker name.");
  await journal({ op: "pin", worker, pins: { tag: reserved.id }, creating: "worker" });
  const live = await inspect(token, target, repo, { ...identity, tag: reserved.id }, true);
  if (!live.reserved) refuse(worker, "The Worker reservation is no longer empty.");
  return uploadPlaceholder(token, target, worker, reserved.id, journal);
};

export const uploadPlaceholder = async (token: string, target: Target, worker: string, tag: string, journal: Journal) => {
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({
    main_module: "placeholder.js", compatibility_date: target.compatibilityDate,
  })], { type: "application/json" }));
  form.append("placeholder.js", new Blob([placeholder], { type: "application/javascript+module" }), "placeholder.js");
  const result = await cloudflare<{ tag: string }>(token, "PUT", scripts(target, worker), form);
  if (!result.tag || result.tag !== tag) refuse(worker, "The placeholder tag differs from the reserved Worker.");
  await journal({ op: "pin", worker, pins: { tag } });
  return result.tag;
};

const verifyBindings = (bindings: Binding[], target: Target, repo: string, identity: Identity) => {
  const { worker, container } = identity;
  const binding = (name: string, type: string) => {
    const found = bindings.filter((b) => b.name === name);
    if (found.length !== 1 || found[0]?.type !== type) return refuse(worker, `Unexpected ${name} binding.`);
    return found[0];
  };
  const deployer = binding("DEPLOYER", "service");
  const services = binding("SERVICES", "service");
  const outposts = binding("OUTPOSTS", "durable_object_namespace");
  if (
    binding("WORKER_NAME", "plain_text").text !== worker ||
    binding("REPO", "plain_text").text?.toLowerCase() !== repo.toLowerCase() ||
    binding("CONTAINER", "plain_text").text !== container ||
    deployer.service !== target.deployer || deployer.entrypoint ||
    services.service !== target.routerWorker || services.entrypoint !== "ServiceGateway" ||
    outposts.class_name !== "OutpostContainer" || (outposts.script_name && outposts.script_name !== worker) || !outposts.namespace_id ||
    (identity.namespaceId && identity.namespaceId !== outposts.namespace_id)
  ) return refuse(worker, "The Worker bindings have changed.");
  return outposts.namespace_id;
};

/** Wrangler reads the namespace ID from the bindings of the version serving traffic. */
const servingBindings = async (token: string, target: Target, worker: string) => {
  const path = scripts(target, worker);
  const { deployments } = await cloudflare<{
    deployments: { versions: { version_id: string; percentage: number }[] }[];
  }>(token, "GET", `${path}/deployments`);
  const versions = deployments[0]?.versions;
  const version = versions?.[0];
  if (versions?.length !== 1 || !version?.version_id || version.percentage !== 100) {
    return refuse(worker, "There is no single serving Worker version.");
  }
  const { resources } = await cloudflare<{ resources: { bindings: Binding[] } }>(
    token, "GET", `${path}/versions/${encodeURIComponent(version.version_id)}`,
  );
  if (resources.bindings === undefined) return [];
  if (!Array.isArray(resources.bindings)) return refuse(worker, "Invalid Worker bindings.");
  return resources.bindings;
};

/** Reads the live version even on delete. A build can replace the placeholder between reconciliations. */
export const inspect = async (token: string, target: Target, repo: string, identity: Identity, reserving = false) => {
  await checkName(target, repo, identity);
  const { worker } = identity;
  const name = worker.replace(/-{2,}/g, "-");
  const [artifact, found, apps] = await Promise.all([
    getRepo(token, target.accountId, target.namespace, worker),
    service(token, target, worker),
    cloudflareList<Application>(token, `${account(target)}/containers/applications?name=${encodeURIComponent(name)}`),
  ]);
  if (artifact) checkedRepo(target, worker, artifact, identity.repoId);
  const matching = apps.filter((app) => app.name === name);
  const app = matching[0];
  if (matching.length > 1 || (app && (!app.id || (identity.appId && identity.appId !== app.id)))) {
    refuse(worker, "The Container application is ambiguous.");
  }
  // A create-only reservation can exist before the legacy service has a script or a serving deployment.
  if (reserving) {
    const reservation = await cloudflareOrNone<{ name: string; id: string }>(token, "GET", workers(target, worker));
    if (reservation) {
      const { id } = reservation;
      const script = found?.default_environment?.script;
      if (!id || reservation.name !== worker || !identity.tag || identity.tag !== id || !identity.repoId ||
        !artifact || app || identity.trigger || identity.namespaceId || (script?.tag && script.tag !== id)) {
        return refuse(worker, "Verify the reserved Worker ID and empty repo before repair.");
      }
      const versions = await cloudflareList<unknown>(token, `${workers(target, id)}/versions`);
      if (!versions.length) {
        if (await triggerFor(token, target, worker, id, artifact.id)) return refuse(worker, "The reservation has a trigger.");
        return { artifact, tag: id, reserved: true };
      }
      if (!script?.tag) return refuse(worker, "The reservation has versions but no serving script.");
    } else if (found) return refuse(worker, "The Worker reservation is missing.");
  }
  if (!found) {
    if (app) refuse(worker, "An application exists without its Worker.");
    return { artifact };
  }
  const tag = found.default_environment?.script?.tag;
  if (!tag || (identity.tag && identity.tag !== tag) || !artifact) {
    return refuse(worker, "The Worker tag or linked Artifacts repo differs.");
  }
  const [bindings, trigger] = await Promise.all([
    servingBindings(token, target, worker),
    triggerFor(token, target, worker, tag, artifact.id),
  ]);
  if (identity.trigger && trigger !== identity.trigger) refuse(worker, "The trigger ID differs.");
  let namespaceId: string | undefined;
  if (bindings.length) {
    namespaceId = verifyBindings(bindings, target, repo, identity);
    if (app && app.durable_objects?.namespace_id !== namespaceId) {
      refuse(worker, "The application points to a different Durable Object namespace.");
    }
  } else {
    if (app || identity.namespaceId) refuse(worker, "A placeholder cannot own a Container application.");
    await checkPlaceholder(token, target, worker);
  }
  return { artifact, tag, namespaceId, appId: app?.id, trigger };
};

export type Observed = Awaited<ReturnType<typeof inspect>>;

export const requireComplete = (worker: string, observed: Observed) => {
  if (!observed.artifact || !observed.tag || !observed.trigger) {
    return refuse(worker, "The linked Worker, repo or trigger is missing.");
  }
  return { ...observed, artifact: observed.artifact, tag: observed.tag, trigger: observed.trigger };
};

export const idle = async (token: string, target: Target, worker: string, tag: string) => {
  const builds = await buildsFor(token, target.accountId, tag);
  if (builds.some((build) => build.status !== "stopped")) {
    throw new Error(`A build can still publish ${worker}. Wait for it to finish before deleting the outpost.`);
  }
  return builds.map(({ build_uuid, status, trigger, build_trigger_metadata: meta }) => ({
    build_uuid, status,
    trigger: trigger && { trigger_uuid: trigger.trigger_uuid },
    build_trigger_metadata: meta && { branch: meta.branch, commit_hash: meta.commit_hash },
  }));
};

export const deleteWorker = async (token: string, target: Target, repo: string, identity: Identity, reserving = false) => {
  const live = await inspect(token, target, repo, identity, reserving);
  if (!live.tag) return;
  if (live.tag !== identity.tag) refuse(identity.worker, "The Worker ID was never recorded.");
  if (live.trigger) refuse(identity.worker, "A trigger is still attached.");
  await idle(token, target, identity.worker, live.tag);
  if (live.appId) {
    if (identity.appId !== live.appId) refuse(identity.worker, "The application ID was never recorded.");
    await cloudflareOrNone(token, "DELETE", `${account(target)}/containers/applications/${encodeURIComponent(live.appId)}`);
  }
  await cloudflareOrNone(token, "DELETE", workers(target, live.tag));
};
