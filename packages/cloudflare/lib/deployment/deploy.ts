import { createResourceRegistry, type NodeDurableRuntime, recordSecretValue, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph, defineResource, ResourceNotFoundError } from "@notation/resource";
import * as v from "valibot";
import { createRepo, deleteRepo, getRepo, repoToken, type Repo } from "./artifacts.ts";
import { cloudflareOrNone } from "./cloudflare-api.ts";
import { buildsFor, recoverStart } from "./builds.ts";
import {
  checkName, checkedRepo, createPlaceholder, deleteWorker, type Identity, idle, inspect, requireComplete, uploadPlaceholder,
} from "./ownership.ts";
import { type Deployment, type Journal, type Receipt, sha256, type Target, type WatchedBuild } from "./protocol.ts";
import { publish } from "./publish.ts";
import { type GitRemote, gitRemote } from "./source-commit.ts";

export const deploymentScope = async (target: Target, repo: string) => ({
  app: `hub-${(await sha256(JSON.stringify([target.accountId, target.namespace, target.prefix]))).slice(0, 28)}`,
  stage: `repo-${(await sha256(repo.toLowerCase())).slice(0, 27)}`,
});

export type Services = {
  token: string;
  journal: Journal;
  remote?: (repo: Repo) => GitRemote;
};

type Location = { AccountId: string; Namespace: string; Repo: string; Worker: string; Container: string };
type ArtifactKey = Location & { RepoId: string };
type WorkerKey = ArtifactKey & { Tag: string };
type BuildKey = WorkerKey & { Trigger: string };
type BuildParams = WorkerKey & { Hash: string };

const field = { propertyType: "param", presence: "required", value: v.string() } as const;
const key = { ...field, secondaryKey: true, immutable: true } as const;
const assigned = { propertyType: "computed", presence: "required", primaryKey: true, value: v.string() } as const;
const observed = { propertyType: "computed", presence: "optional", value: v.string() } as const;
const location = { AccountId: key, Namespace: key, Repo: key, Worker: key, Container: key };
const provider = "@notation/factory-cloudflare";
const types = { artifact: "factory/outposts/Artifact", outpost: "factory/outposts/Worker", build: "factory/outposts/Build" } as const;
const missing = (worker: string): never => { throw new ResourceNotFoundError(`No resource for ${worker}.`); };

const identity = (params: Location & Partial<BuildKey>) => ({
  worker: params.Worker, container: params.Container, repoId: params.RepoId, tag: params.Tag, trigger: params.Trigger,
});

const published = (receipt: Receipt) => receipt.imported !== undefined || receipt.commit || receipt.pending?.starting;

/** Checks the previous graph before changing Cloudflare, including on a first-sync removal. */
const preflight = async (job: Deployment, services: Services, runtime: NodeDurableRuntime) => {
  const { target, repo } = job;
  const previous = new Map<string, Identity>();
  const recordedHashes = new Map<string, string>();
  const records = await runtime.state.values();
  const ids = new Set(records.map((record) => record.id));
  for (const record of records) {
    const saved = { ...record.params, ...record.output };
    if (record.provider !== provider || saved.AccountId !== target.accountId || saved.Namespace !== target.namespace ||
      saved.Repo !== repo.toLowerCase() || typeof saved.Worker !== "string" || typeof saved.Container !== "string" ||
      record.kind || record.retired?.length) throw new Error(`Unexpected outpost state at ${record.id}.`);
    // A Build also carries its parents' IDs. Those copies cannot replace the parent records during destroy.
    const kind = Object.entries(types).find(([, type]) => type === record.type)?.[0];
    const parents = kind === "artifact" ? [] : [`artifact:${saved.Worker}`];
    if (kind === "build") parents.push(`outpost:${saved.Worker}`);
    if (!kind || record.id !== `${kind}:${saved.Worker}` || parents.length !== record.dependsOn?.length ||
      parents.some((id) => !ids.has(id) || !record.dependsOn?.includes(id))) {
      throw new Error(`Incomplete outpost graph at ${record.id}. Restore the outpost store.`);
    }
    for (const field of ["AccountId", "Namespace", "Repo", "Worker", "Container", "RepoId", "Tag"]) {
      if (field in record.params && field in record.output && record.params[field] !== record.output[field]) {
        throw new Error(`Conflicting ${field} at ${record.id}.`);
      }
    }
    const current = previous.get(saved.Worker) ?? { worker: saved.Worker, container: saved.Container };
    if (current.container !== saved.Container) throw new Error(`Conflicting containers at ${record.id}.`);
    if (typeof record.params.Hash === "string") recordedHashes.set(saved.Worker, record.params.Hash);
    for (const [field, value] of Object.entries({
      repoId: saved.RepoId, tag: saved.Tag, trigger: saved.Trigger, appId: saved.ApplicationId, namespaceId: saved.NamespaceId,
    })) {
      if (value === undefined) continue;
      const known = current[field as keyof Identity];
      if (typeof value !== "string" || !value || (known && known !== value)) throw new Error(`Conflicting identity at ${record.id}.`);
      Object.assign(current, { [field]: value });
    }
    previous.set(saved.Worker, current);
  }
  const recorded = new Map([...previous].map(([name, unit]) => [name, { ...unit }]));
  const desired = job.action === "adopt" ? job.inventory : job.action === "deploy" ? job.sources : [];
  // A reachable but empty replacement store must never turn a destroy into a successful no-op.
  for (const tracked of job.tracked ?? []) {
    if (previous.has(tracked.worker)) continue;
    const saved = await services.journal({ op: "read", worker: tracked.worker });
    if (saved.creating === "repo" || (saved.pins?.repoId && !saved.pins.tag)) {
      previous.set(tracked.worker, { ...tracked });
      continue;
    }
    const live = await inspect(services.token, target, repo, tracked);
    if (live.artifact || live.tag) throw new Error(`Missing deployment state for ${tracked.worker}. Restore the outpost store.`);
    if (saved.deleting) await services.journal({ op: "forget", worker: tracked.worker });
  }
  const wanted = new Set<string>();
  for (const unit of desired) {
    await checkName(target, repo, unit);
    if (wanted.has(unit.worker)) throw new Error(`Duplicate outpost Worker ${unit.worker}.`);
    wanted.add(unit.worker);
    if (!previous.has(unit.worker)) previous.set(unit.worker, { worker: unit.worker, container: unit.container });
  }
  const cleanup: (() => Promise<void>)[] = [];
  for (const unit of previous.values()) {
    const { worker } = unit;
    const receipt = await services.journal({ op: "read", worker });
    for (const [field, value] of Object.entries(receipt.pins ?? {})) {
      const known = unit[field as keyof Identity];
      if (known && known !== value) throw new Error(`Conflicting ${field} for ${worker}.`);
      Object.assign(unit, { [field]: value });
    }
    const reserving = receipt.creating === "worker";
    const live = await inspect(services.token, target, repo, receipt.deleting ? { ...unit, trigger: undefined } : unit, reserving);
    if (reserving && live.tag && !live.reserved) {
      if (live.namespaceId || live.trigger || unit.tag !== live.tag) throw new Error(`Unexpected publication for ${worker}.`);
      await services.journal({ op: "pin", worker, pins: { tag: live.tag } });
    }
    const removing = !wanted.has(worker);
    if (live.trigger && unit.trigger && live.trigger !== unit.trigger) throw new Error(`Changed trigger for ${worker}.`);
    if (job.action !== "adopt" && ((live.artifact && !unit.repoId) || (live.tag && !unit.tag) || (live.trigger && !unit.trigger))) {
      throw new Error(`Untracked resource for ${worker}. Verify the ${receipt.creating ?? "deployment"} before repair.`);
    }
    if (!receipt.deleting && ((unit.appId && !live.appId) || (unit.tag && !live.tag) || (unit.repoId && !live.artifact))) {
      throw new Error(`A recorded resource for ${worker} is missing.`);
    }
    if (removing && live.appId && !unit.appId) throw new Error(`Sync ${worker} to record its application before removal.`);
    if (live.namespaceId && !unit.namespaceId && job.action !== "adopt" && !published(receipt)) {
      throw new Error(`No first build recorded for ${worker}.`);
    }
    if (job.action === "adopt") {
      if (!wanted.has(unit.worker)) throw new Error("Adoption would remove a recorded outpost.");
      requireComplete(unit.worker, live);
      const item = job.inventory.find((item) => item.worker === worker)!;
      // A late inventory can arrive after Notation committed a deploy but its reply was lost.
      item.hash = recordedHashes.get(worker) ?? receipt.imported ?? item.hash;
    } else {
      if (receipt.deleting && wanted.has(unit.worker)) throw new Error(`Finish removing ${unit.worker} before redeploying it.`);
      if (!receipt.deleting && unit.trigger) requireComplete(unit.worker, live);
      if (removing) {
        const pending = receipt.pending;
        if (pending) {
          if (!live.artifact || pending.repoId !== live.artifact.id || pending.tag !== live.tag ||
            (pending.trigger && pending.trigger !== live.trigger)) {
            throw new Error(`Recover the interrupted build of ${worker} before removing it.`);
          }
          const head = await (await remoteFor(services, target, live.artifact)).head();
          if (head !== pending.commit && head !== pending.previous) throw new Error(`Unexpected Artifacts main for ${worker}.`);
          // A removal can be the first request after losing a push or start response.
          if (pending.starting || (!pending.manual && head === pending.commit)) {
            const builds = await buildsFor(services.token, target.accountId, pending.tag);
            if (head !== pending.commit || !live.trigger) throw new Error(`Unexpected publication for ${worker}.`);
            if (pending.starting) recoverStart(builds, pending.starting, live.trigger, pending.commit);
            else if (!builds.some((b) => b.build_trigger_metadata?.commit_hash === pending.commit &&
              (!b.trigger || b.trigger.trigger_uuid === live.trigger))) throw new Error(`Waiting for the build of ${worker}.`);
          }
          cleanup.push(async () => { await services.journal({ op: "cancel", worker, commit: pending.commit, head }); });
        }
        const builds = live.tag ? await idle(services.token, target, worker, live.tag) : [];
        await services.journal({ op: "checkIdle", worker, builds });
        const saved = recorded.get(worker);
        // Notation cannot sweep a create whose response never reached its state store.
        if (!saved?.trigger) cleanup.push(async () => {
          await services.journal({ op: "deleting", worker, builds });
          if (live.trigger) {
            await inspect(services.token, target, repo, unit);
            await cloudflareOrNone(services.token, "DELETE", `/accounts/${target.accountId}/builds/triggers/${encodeURIComponent(live.trigger)}`);
          }
          if (!saved?.tag && live.tag) await deleteWorker(services.token, target, repo, { ...unit, trigger: undefined }, reserving);
          if (!saved?.repoId) {
            const remaining = await inspect(services.token, target, repo, { ...unit, trigger: undefined });
            if (remaining.tag) throw new Error(`A Worker still uses ${worker}.`);
            if (remaining.artifact) await deleteRepo(services.token, target.accountId, target.namespace, worker);
          }
        });
      }
    }
    if (job.action === "adopt" || (live.appId && !unit.appId) || (live.namespaceId && !unit.namespaceId)) {
      const pins = { repoId: live.artifact?.id, tag: live.tag, trigger: live.trigger, appId: live.appId, namespaceId: live.namespaceId };
      const imported = job.action === "adopt" ? job.inventory.find((item) => item.worker === worker)!.hash : undefined;
      const saved = await services.journal({ op: "pin", worker, pins, imported });
      Object.assign(unit, saved.pins);
    }
  }
  for (const remove of cleanup) await remove();
  return previous;
};

const remoteFor = async (services: Services, target: Target, artifact: Repo) => {
  if (services.remote) return services.remote(artifact);
  const write = await repoToken(services.token, target.accountId, target.namespace, artifact.name);
  recordSecretValue(write);
  return gitRemote(artifact.remote, write);
};

const repair = async (job: Extract<Deployment, { action: "repair" }>, services: Services) => {
  const { target, repo, repair: request } = job;
  const { worker, repoId } = request;
  const { journal, token } = services;
  const saved = await journal({ op: "read", worker });
  const live = await inspect(token, target, repo, request, request.kind === "worker");
  if (saved.deleting || !live.artifact || !repoId || repo !== request.repo) throw new Error(`Invalid repair for ${worker}.`);
  if (request.kind === "application") {
    const { appId, namespaceId, trigger, tag } = request;
    if (!appId || !namespaceId || !trigger || !tag || saved.pins?.tag !== tag || saved.pins.trigger !== trigger ||
      saved.pins.repoId !== repoId || saved.pins.appId || live.appId !== appId || live.namespaceId !== namespaceId) {
      throw new Error(`Cannot confirm application for ${worker}.`);
    }
    await journal({ op: "pin", worker, pins: { appId, namespaceId } });
    return;
  }
  const head = await (await remoteFor(services, target, live.artifact)).head();
  if (request.kind === "repo") {
    if (saved.creating !== "repo" || live.tag || head !== null) throw new Error(`Cannot confirm empty repo ${worker}.`);
    await journal({ op: "pin", worker, pins: { repoId } });
    return;
  }
  if (request.kind === "worker") {
    if (saved.creating !== "worker" || saved.pins?.repoId !== repoId || saved.pins.tag ||
      !live.reserved || live.tag !== request.tag || head !== null) throw new Error(`Cannot confirm empty Worker ${worker}.`);
    await journal({ op: "pin", worker, pins: { tag: request.tag }, creating: "worker" });
    return;
  }
  const { tag, trigger, commit } = request;
  if (!commit || head !== commit || !tag || live.tag !== tag || !trigger || live.trigger !== trigger) {
    throw new Error(`The live publication for ${worker} differs.`);
  }
  if (request.kind === "retry-not-started" || request.kind === "retry-started") {
    const builds = await buildsFor(token, target.accountId, tag);
    if (request.kind === "retry-started") {
      const matches = builds.filter((build) => build.build_uuid === request.build);
      if (matches.length !== 1) throw new Error(`Cannot verify retry for ${worker}.`);
      await journal({ op: "confirmRetry", worker, commit, tag, trigger, repoId, build: matches[0]! });
    } else {
      await journal({ op: "cancelRetry", worker, commit, tag, trigger, repoId, builds: builds.map((b) => b.build_uuid) });
    }
    return;
  }
  const pending = saved.pending;
  if (!pending || pending.commit !== commit || !pending.manual || pending.tag !== tag ||
    pending.repoId !== repoId || pending.repo.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(`The interrupted publication for ${worker} differs.`);
  }
  if (request.kind === "trigger" && saved.creating === "trigger" && !pending.starting) {
    await journal({ op: "pin", worker, pins: { trigger } });
    return;
  }
  if (!pending.starting || pending.trigger !== trigger) throw new Error(`No interrupted start for ${worker}.`);
  const builds = await buildsFor(token, target.accountId, tag);
  if (request.kind === "started") {
    const build = recoverStart(builds.filter((b) => b.build_uuid === request.build), pending.starting, trigger, commit);
    const { ref, hash, container } = pending;
    await journal({ op: "accept", build: { worker, container, tag, repoId, trigger, repo, ref, commit, hash, build } });
    return;
  }
  if (request.kind !== "not-started" || builds.some((b) => !pending.starting!.before.includes(b.build_uuid))) {
    throw new Error(`Cannot rule out a build for ${commit}.`);
  }
  await journal({ op: "cancel", worker, commit, head });
};

/** The classes close over this request. Notation records even hidden params in the workflow journal. */
export const reconcile = async (job: Deployment, services: Services, runtime: NodeDurableRuntime) => {
  if (job.action === "repair") {
    await repair(job, services);
    return [];
  }
  if (!["adopt", "deploy", "destroy"].includes(job.action)) throw new Error("Unknown outpost operation.");
  const { token, journal } = services;
  const { target, repo } = job;
  const { accountId, namespace } = target;
  const previous = await preflight(job, services, runtime);
  const mutating = () => {
    if (job.action === "adopt") throw new Error("Adoption cannot create, change or delete outpost resources.");
  };
  const observe = async (params: Location & Partial<BuildKey>) => {
    const known = previous.get(params.Worker)!;
    const { worker, appId, namespaceId } = known;
    const live = await inspect(token, target, repo, { ...identity(params), appId, namespaceId });
    if (appId && !live.appId) throw new Error(`The recorded application for ${worker} is missing.`);
    if ((live.namespaceId && !namespaceId) || (live.appId && !appId)) {
      if (!published(await journal({ op: "read", worker }))) throw new Error(`No first build recorded for ${worker}.`);
      const pins = { appId: live.appId, namespaceId: live.namespaceId };
      await journal({ op: "pin", worker, pins });
      Object.assign(known, pins);
    }
    return live;
  };

  const Artifact = defineResource<{
    Key: ArtifactKey; CreateParams: Location; UpdateParams: {}; ReadResult: {};
  }>({ type: types.artifact, provider }).defineSchema({
    ...location, RepoId: assigned,
  }).defineOperations({
    find: async (params) => {
      const live = await observe(params);
      if (!live.artifact) return missing(params.Worker);
      if (job.action !== "adopt" && previous.get(params.Worker)?.repoId !== live.artifact.id) {
        throw new Error(`Refusing an untracked Artifacts repo ${params.Worker}.`);
      }
      return { RepoId: live.artifact.id };
    },
    create: async ({ Worker }) => {
      mutating();
      await journal({ op: "pin", worker: Worker, pins: {}, creating: "repo" });
      const artifact = checkedRepo(target, Worker, await createRepo(token, accountId, namespace, Worker));
      await journal({ op: "pin", worker: Worker, pins: { repoId: artifact.id } });
      return { RepoId: artifact.id };
    },
    read: async ({ Worker, RepoId }) => {
      const artifact = await getRepo(token, accountId, namespace, Worker);
      if (!artifact) throw new Error(`The recorded Artifacts repo ${Worker} is missing.`);
      checkedRepo(target, Worker, artifact, RepoId);
      return {};
    },
    delete: async (params) => {
      mutating();
      const live = await inspect(token, target, repo, identity(params));
      if (live.tag) throw new Error(`A Worker still uses ${params.Worker}.`);
      if (live.artifact) await deleteRepo(token, accountId, namespace, params.Worker);
    },
  });

  const Worker = defineResource<{
    Key: WorkerKey; CreateParams: ArtifactKey; UpdateParams: {}; ReadResult: { ApplicationId?: string; NamespaceId?: string };
  }>({ type: types.outpost, provider }).defineSchema({
    ...location, RepoId: key, Tag: assigned, ApplicationId: observed, NamespaceId: observed,
  }).defineOperations({
    find: async (params) => {
      const unit = previous.get(params.Worker)!;
      const reserving = (await journal({ op: "read", worker: params.Worker })).creating === "worker";
      const live = await inspect(token, target, repo, unit, reserving);
      if (!live.tag) return missing(params.Worker);
      if (unit.tag !== live.tag) {
        throw new Error(`Refusing an untracked Worker ${params.Worker}.`);
      }
      if (live.reserved) {
        if (job.action !== "deploy") throw new Error("Only deploy can finish reserving a Worker.");
        return { Tag: await uploadPlaceholder(token, target, params.Worker, live.tag, journal) };
      }
      return { Tag: live.tag };
    },
    create: async (params) => {
      mutating();
      return { Tag: await createPlaceholder(token, target, repo, identity(params), journal) };
    },
    read: async (params) => {
      const live = await observe(params);
      if (!live.tag) throw new Error(`The recorded Worker ${params.Worker} is missing.`);
      return {
        ...(live.appId && { ApplicationId: live.appId }),
        ...(live.namespaceId && { NamespaceId: live.namespaceId }),
      };
    },
    delete: async (params) => {
      mutating();
      await deleteWorker(token, target, repo, { ...previous.get(params.Worker)!, trigger: undefined });
    },
  });

  const schedule = async (params: BuildParams, trigger?: string) => {
    if (job.action !== "deploy") throw new Error("Only deploy can publish a source.");
    const source = job.sources.find((item) => item.worker === params.Worker && item.hash === params.Hash);
    if (!source) throw new Error(`No source for ${params.Worker}.`);
    const verify = async (expected?: string) => {
      const live = await observe(params);
      if (!live.tag || !live.artifact || live.trigger !== expected) {
        throw new Error(`The publication target for ${params.Worker} changed.`);
      }
      return live.artifact;
    };
    const remote = await remoteFor(services, target, await verify(trigger));
    return publish({
      source, repo, ref: job.ref, tag: params.Tag, repoId: params.RepoId,
      trigger, remote, journal, target, token, verify,
    });
  };

  const Build = defineResource<{
    Key: BuildKey; CreateParams: BuildParams; UpdateParams: { Hash: string }; ReadResult: { Hash: string };
  }>({ type: types.build, provider }).defineSchema({
    ...location, RepoId: key, Tag: key, Trigger: assigned, Hash: field,
  }).defineOperations({
    find: async (params) => {
      const live = await observe(params);
      if (!live.trigger) return missing(params.Worker);
      if (previous.get(params.Worker)?.trigger !== live.trigger) {
        throw new Error(`Untracked build trigger for ${params.Worker}.`);
      }
      return { Trigger: live.trigger };
    },
    create: async (params) => ({ Trigger: await schedule(params) }),
    read: async (params) => {
      requireComplete(params.Worker, await observe(params));
      if (job.action === "adopt") return { Hash: job.inventory.find((u) => u.worker === params.Worker)!.hash };
      const saved = await journal({ op: "read", worker: params.Worker });
      return { Hash: saved.pending ? "" : saved.hash };
    },
    update: async ({ Trigger }, _patch, params) => { await schedule(params, Trigger); },
    delete: async (params) => {
      mutating();
      const { Worker, Tag, Trigger } = params;
      const known = previous.get(Worker)!;
      const live = await inspect(token, target, repo, { ...known, trigger: undefined });
      if (live.appId && !known.appId) throw new Error(`Record the application for ${Worker} before removal.`);
      const saved = await journal({ op: "read", worker: Worker });
      if (!saved.deleting && known.appId && !live.appId) throw new Error(`The recorded application for ${Worker} is missing.`);
      if (!live.trigger && saved.deleting) return;
      if (requireComplete(Worker, live).trigger !== Trigger) throw new Error(`The trigger for ${Worker} changed.`);
      const builds = await idle(token, target, Worker, Tag);
      await journal({ op: "deleting", worker: Worker, builds });
      await cloudflareOrNone(token, "DELETE", `/accounts/${accountId}/builds/triggers/${encodeURIComponent(Trigger)}`);
    },
  });

  const scope = await deploymentScope(target, repo);
  const units = job.action === "adopt" ? job.inventory : job.action === "deploy" ? job.sources : [];
  const { resources } = await collectResourceGraph(() => {
    for (const { worker, container, hash } of units) {
      const config = { AccountId: accountId, Namespace: namespace, Repo: repo.toLowerCase(), Worker: worker, Container: container };
      const artifact = new Artifact(`artifact:${worker}`, { config });
      const RepoId = artifact.outputRef("RepoId");
      const script = new Worker(`outpost:${worker}`, { config: { ...config, RepoId } });
      new Build(`build:${worker}`, { config: { ...config, RepoId, Tag: script.outputRef("Tag"), Hash: hash } });
    }
  }, { scope });
  await runHoldingDeployment({
    runtime, resources, registry: createResourceRegistry([Artifact, Worker, Build]),
    executionId: crypto.randomUUID(),
    ...(job.action === "destroy" ? { workflowId: "destroy" as const } : { workflowId: "deploy" as const }),
    params: { concurrency: 1 },
  });
  // Keep deletion evidence until Notation has committed the last resource removal.
  const retained = new Set(units.map(({ worker }) => worker));
  for (const worker of previous.keys()) {
    if (!retained.has(worker)) await journal({ op: "forget", worker });
  }
  const builds: WatchedBuild[] = [];
  if (job.action === "deploy") {
    for (const { worker, hash } of job.sources) {
      const { queued, commit } = await journal({ op: "read", worker });
      if (queued && queued.commit === commit && queued.hash === hash) builds.push(queued);
    }
  }
  if (job.action === "destroy" && (await runtime.state.values()).length) throw new Error(`Incomplete cleanup of ${repo}.`);
  return builds;
};
