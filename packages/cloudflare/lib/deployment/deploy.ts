import { createResourceRegistry, type NodeDurableRuntime, recordSecretValue, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph, defineResource, ResourceNotFoundError } from "@notation/resource";
import * as v from "valibot";
import { createRepo, deleteRepo, getRepo, repoToken, type Repo } from "./artifacts.ts";
import { cloudflareOrNone } from "./cloudflare-api.ts";
import {
  checkName, checkedRepo, createPlaceholder, deleteWorker, type Identity, idle, inspect, requireComplete,
} from "./ownership.ts";
import { type Deployment, type Journal, sha256, type Target, type WatchedBuild } from "./protocol.ts";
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
const missing = (worker: string): never => { throw new ResourceNotFoundError(`No resource for ${worker}.`); };

const identity = (params: Location & Partial<BuildKey>) => ({
  worker: params.Worker, container: params.Container, repoId: params.RepoId, tag: params.Tag, trigger: params.Trigger,
});

/** Check the entire previous graph before allowing the first mutation, including on a first-sync removal. */
const preflight = async (job: Deployment, services: Services, runtime: NodeDurableRuntime) => {
  const { target, repo } = job;
  const previous = new Map<string, Identity>();
  for (const record of await runtime.state.values()) {
    const saved = { ...record.params, ...record.output };
    if (record.provider !== provider || saved.AccountId !== target.accountId || saved.Namespace !== target.namespace ||
      saved.Repo !== repo.toLowerCase() || typeof saved.Worker !== "string" || typeof saved.Container !== "string" ||
      record.retired?.length) throw new Error(`Unexpected outpost state at ${record.id}.`);
    const current = previous.get(saved.Worker) ?? { worker: saved.Worker, container: saved.Container };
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
  const desired = job.action === "adopt" ? job.inventory : job.action === "deploy" ? job.sources : [];
  // A reachable but empty replacement store must never turn a destroy into a successful no-op.
  for (const tracked of job.tracked ?? []) {
    if (previous.has(tracked.worker)) continue;
    const live = await inspect(services.token, target, repo, tracked);
    if (live.artifact || live.tag) throw new Error(`Missing deployment state for ${tracked.worker}. Restore the outpost store.`);
  }
  const wanted = new Set<string>();
  for (const unit of desired) {
    await checkName(target, repo, unit);
    if (wanted.has(unit.worker)) throw new Error(`Duplicate outpost Worker ${unit.worker}.`);
    wanted.add(unit.worker);
    if (job.action === "adopt" && !previous.has(unit.worker)) previous.set(unit.worker, unit);
  }
  for (const unit of previous.values()) {
    const receipt = await services.journal({ op: "read", worker: unit.worker });
    const live = await inspect(services.token, target, repo, receipt.deleting ? { ...unit, trigger: undefined } : unit);
    if (job.action === "adopt") {
      if (!wanted.has(unit.worker)) throw new Error("Adoption would remove a recorded outpost.");
      requireComplete(unit.worker, live);
    } else {
      if (receipt.deleting && wanted.has(unit.worker)) throw new Error(`Finish removing ${unit.worker} before redeploying it.`);
      if (!receipt.deleting && unit.trigger) requireComplete(unit.worker, live);
      if (!wanted.has(unit.worker)) {
        if (receipt.pending) throw new Error(`Recover the interrupted build of ${unit.worker} before removing it.`);
        if (live.tag) await idle(services.token, target, unit.worker, live.tag);
      }
    }
  }
  return previous;
};

/** The classes close over this request. Notation records even hidden params in the workflow journal. */
export const reconcile = async (job: Deployment, services: Services, runtime: NodeDurableRuntime) => {
  if (!["adopt", "deploy", "destroy"].includes(job.action)) throw new Error("Unknown outpost operation.");
  const { token, journal } = services;
  const { target, repo } = job;
  const { accountId, namespace } = target;
  const previous = await preflight(job, services, runtime);
  const mutating = () => {
    if (job.action === "adopt") throw new Error("Adoption cannot create, change or delete outpost resources.");
  };
  const observe = (params: Location & Partial<BuildKey>) => inspect(token, target, repo, identity(params));

  const Artifact = defineResource<{
    Key: ArtifactKey; CreateParams: Location; UpdateParams: {}; ReadResult: {};
  }>({ type: "factory/outposts/Artifact", provider }).defineSchema({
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
      const artifact = checkedRepo(target, Worker, await createRepo(token, accountId, namespace, Worker));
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
      const live = await observe(params);
      if (live.tag) throw new Error(`A Worker still uses ${params.Worker}.`);
      if (live.artifact) await deleteRepo(token, accountId, namespace, params.Worker);
      await journal({ op: "forget", worker: params.Worker });
    },
  });

  const Worker = defineResource<{
    Key: WorkerKey; CreateParams: ArtifactKey; UpdateParams: {}; ReadResult: { ApplicationId?: string; NamespaceId?: string };
  }>({ type: "factory/outposts/Worker", provider }).defineSchema({
    ...location, RepoId: key, Tag: assigned, ApplicationId: observed, NamespaceId: observed,
  }).defineOperations({
    find: async (params) => {
      const live = await observe(params);
      if (!live.tag) return missing(params.Worker);
      if (job.action !== "adopt" && previous.get(params.Worker)?.tag !== live.tag) {
        throw new Error(`Refusing an untracked Worker ${params.Worker}.`);
      }
      return { Tag: live.tag };
    },
    create: async ({ Worker }) => {
      mutating();
      return { Tag: await createPlaceholder(token, target, Worker) };
    },
    read: async (params) => {
      const live = await observe(params);
      if (!live.tag) throw new Error(`The recorded Worker ${params.Worker} is missing.`);
      return {
        ...(live.appId && { ApplicationId: live.appId }),
        ...(live.namespaceId && { NamespaceId: live.namespaceId }),
      };
    },
    delete: async (params, state) => {
      mutating();
      await deleteWorker(token, target, repo, { ...identity(params), appId: state.ApplicationId, namespaceId: state.NamespaceId });
    },
  });

  const schedule = async (params: BuildParams, trigger?: string) => {
    if (job.action !== "deploy") throw new Error("Only deploy can publish a source.");
    const source = job.sources.find((item) => item.worker === params.Worker && item.hash === params.Hash);
    if (!source) throw new Error(`No source for ${params.Worker}.`);
    const live = await observe(params);
    if (!live.tag || !live.artifact || live.trigger !== trigger) throw new Error(`The publication target for ${params.Worker} changed.`);
    let remote = services.remote?.(live.artifact);
    if (!remote) {
      const write = await repoToken(token, accountId, namespace, params.Worker);
      recordSecretValue(write);
      remote = gitRemote(live.artifact.remote, write);
    }
    return publish({
      source, repo, ref: job.ref, tag: params.Tag, repoId: params.RepoId,
      trigger, remote, journal, target, token,
    });
  };

  const Build = defineResource<{
    Key: BuildKey; CreateParams: BuildParams; UpdateParams: { Hash: string }; ReadResult: { Hash: string };
  }>({ type: "factory/outposts/Build", provider }).defineSchema({
    ...location, RepoId: key, Tag: key, Trigger: assigned, Hash: field,
  }).defineOperations({
    find: async (params) => {
      const live = await observe(params);
      if (!live.trigger) return missing(params.Worker);
      if (job.action !== "adopt" && !previous.get(params.Worker)?.trigger) {
        const saved = await journal({ op: "read", worker: params.Worker });
        if (!saved.pending && !saved.commit) throw new Error(`Untracked build trigger for ${params.Worker}.`);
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
      const live = await observe({ ...params, Trigger: undefined });
      const saved = await journal({ op: "read", worker: Worker });
      if (!live.trigger && saved.deleting) return;
      if (requireComplete(Worker, live).trigger !== Trigger) throw new Error(`The trigger for ${Worker} changed.`);
      await idle(token, target, Worker, Tag);
      await journal({ op: "deleting", worker: Worker });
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
  const builds: WatchedBuild[] = [];
  if (job.action === "deploy") {
    for (const { worker } of job.sources) {
      const { queued } = await journal({ op: "read", worker });
      if (queued && queued.ref === job.ref) builds.push(queued);
    }
  }
  if (job.action === "destroy" && (await runtime.state.values()).length) throw new Error(`Incomplete cleanup of ${repo}.`);
  return builds;
};
