import { getRepo, type Repo } from "./artifacts.ts";
import { buildsFor, triggerFor } from "./builds.ts";
import { cloudflare, cloudflareList, cloudflareOrNone } from "./cloudflare-api.ts";
import { type Outpost, outpostWorkerName, type Pins, type Receipt, type Target } from "./protocol.ts";

export type Identity = Outpost & {
  repoId?: string;
  tag?: string;
  trigger?: string;
  appId?: string;
  namespaceId?: string;
  owner?: string;
};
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

// Record the reserved ID in Notation before uploading any code.
export const reserveWorker = async (token: string, target: Target, worker: string, owner: string) => {
  const reserved = await cloudflare<{ name: string; id: string }>(
    token, "POST", `${account(target)}/workers/workers`, { name: worker, tags: [owner] },
  );
  if (reserved.name !== worker || !reserved.id) refuse(worker, "Cloudflare did not reserve the Worker name.");
  return reserved.id;
};

export const uploadPlaceholder = (token: string, target: Target, tag: string) =>
  cloudflare(token, "POST", `${workers(target, tag)}/versions?deploy=true`, {
    compatibility_date: target.compatibilityDate,
    main_module: "placeholder.js",
    modules: [{ name: "placeholder.js", content_type: "application/javascript+module", content_base64: btoa(placeholder) }],
  });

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
const servingVersion = async (token: string, target: Target, worker: string) => {
  const path = scripts(target, worker);
  const { deployments } = await cloudflare<{
    deployments: { versions: { version_id: string; percentage: number }[] }[];
  }>(token, "GET", `${path}/deployments`);
  const versions = deployments[0]?.versions;
  const version = versions?.[0];
  if (versions?.length !== 1 || !version?.version_id || version.percentage !== 100) {
    return refuse(worker, "There is no single serving Worker version.");
  }
  const { resources, annotations } = await cloudflare<{
    resources: { bindings?: Binding[] }; annotations?: { "workers/tag"?: string };
  }>(token, "GET", `${path}/versions/${encodeURIComponent(version.version_id)}`);
  const { bindings = [] } = resources;
  if (!Array.isArray(bindings)) return refuse(worker, "Invalid Worker bindings.");
  return { bindings, version: annotations?.["workers/tag"] };
};

/** Reads the live version even on delete. A build can replace the placeholder between reconciliations. */
export const inspect = async (token: string, target: Target, repo: string, identity: Identity) => {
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
  if (!found?.default_environment?.script?.tag || (!identity.trigger && !identity.namespaceId && !app)) {
    const reservation = await cloudflareOrNone<{ name: string; id: string; tags?: string[] }>(token, "GET", workers(target, worker));
    if (reservation) {
      const { id } = reservation;
      if (!id || reservation.name !== worker || (identity.tag && identity.tag !== id)) {
        return refuse(worker, "The reserved Worker ID differs.");
      }
      const versions = await cloudflareList<unknown>(token, `${workers(target, id)}/versions`);
      if (!versions.length) {
        if (!artifact || app || identity.trigger || identity.namespaceId || !identity.owner ||
          !reservation.tags?.includes(identity.owner) || await triggerFor(token, target, worker, id, artifact.id)) {
          return refuse(worker, "The Worker reservation is not empty or belongs to someone else.");
        }
        return { artifact, tag: id, reserved: true };
      }
      if (!found?.default_environment?.script?.tag) return refuse(worker, "There is no serving script.");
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
  const [{ bindings, version }, build] = await Promise.all([
    servingVersion(token, target, worker),
    triggerFor(token, target, worker, tag, artifact.id, identity.owner),
  ]);
  const trigger = build?.trigger_uuid;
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
  return { artifact, tag, namespaceId, appId: app?.id, trigger, version, gated: build?.deploy_command.startsWith("node ") };
};

export type Observed = Awaited<ReturnType<typeof inspect>>;

export const applyPins = (unit: Identity, pins?: Pins) => {
  if ((pins?.appId && unit.appId && pins.appId !== unit.appId) ||
    (pins?.namespaceId && unit.namespaceId && pins.namespaceId !== unit.namespaceId)) {
    refuse(unit.worker, "Conflicting application or namespace IDs.");
  }
  Object.assign(unit, pins);
};

// Wrangler can create the namespace before the image or application. Only the approved version may introduce either ID.
export const newBindings = (worker: string, live: Observed, receipt: Receipt, adopting = false) => {
  const { appId, namespaceId } = live;
  if ((!appId || receipt.pins?.appId) && (!namespaceId || receipt.pins?.namespaceId)) return;
  if (!adopting && (!receipt.version || live.version !== receipt.version)) {
    refuse(worker, "The serving version cannot prove who created the application or namespace.");
  }
  return { appId, namespaceId };
};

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

export const deleteWorker = async (token: string, target: Target, repo: string, identity: Identity) => {
  const live = await inspect(token, target, repo, identity);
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
