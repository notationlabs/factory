import { createResourceRegistry, type NodeDurableRuntime, recordSecretValue, ResourcesFailedError, runHoldingDeployment } from "@notation/core";
import { collectResourceGraph, defineResource, ResourceCreationUnknownError, ResourceNotFoundError } from "@notation/resource";
import * as v from "valibot";
import { createRepo, deleteRepo, getRepo } from "./artifacts.ts";
import { createTrigger, publicationSettings } from "./builds.ts";
import { cloudflareOrNone, rejectedPost } from "./cloudflare-api.ts";
import { provider, readGraph, types, type Unit } from "./graph.ts";
import { type Observed, checkName, checkedRepo, deleteWorker, getWorker, idle, inspect, newBindings, requireComplete, reserveWorker, uploadPlaceholder } from "./ownership.ts";
import { type Deployment, DeploymentRejected, type Journal, sha256, type Target, type WatchedBuild } from "./protocol.ts";
import { stageSource, publish, verifyHead } from "./publish.ts";
import type { Repo } from "./artifacts.ts";
import type { GitRemote } from "./source-commit.ts";

// Notation keeps the error name when several resources fail or a dependent resource is blocked.
export const isRejection = (error: unknown) => ResourcesFailedError.is(error)
  ? error.failed.some(({ name }) => name === DeploymentRejected.code)
  : error instanceof Error && error.name === DeploymentRejected.code;

export const deploymentScope = async (target: Target, repo: string) => ({
  app: `hub-${(await sha256(JSON.stringify([target.accountId, target.namespace, target.prefix]))).slice(0, 28)}`,
  stage: `repo-${(await sha256(repo.toLowerCase())).slice(0, 27)}`,
});

export type Services = {
  token: string;
  journal: Journal;
  remote?: (repo: Repo) => GitRemote;
};

type Location = { AccountId: string; Namespace: string; Repo: string; Worker: string; Container: string; Owner: string };
type ArtifactKey = Location & { RepoId: string };
type WorkerKey = ArtifactKey & { Tag: string };
type BuildKey = WorkerKey & { Trigger: string };

const key = { propertyType: "param", presence: "required", value: v.string(), secondaryKey: true, immutable: true } as const;
const assigned = { propertyType: "computed", presence: "required", primaryKey: true, value: v.string() } as const;
const location = { AccountId: key, Namespace: key, Repo: key, Worker: key, Container: key, Owner: key };
const missing = (worker: string): never => { throw new ResourceNotFoundError(`No resource for ${worker}.`); };

// A lost create reply must leave the marker in Notation so find can identify the original resource.
const create = async <T>(write: () => Promise<T>) => {
  try {
    return await write();
  } catch (error) {
    if (rejectedPost(error)) throw error;
    throw new ResourceCreationUnknownError(String(error));
  }
};

const checkTracked = (unit: Unit, live: Observed) => {
  const { worker, creating, owner } = unit;
  // Only a matching creation marker can stand in for an ID lost with the create response.
  if (live.artifact && !unit.repoId && !(creating === "artifact" && live.artifact.description === owner)) {
    throw new DeploymentRejected(`Untracked Artifacts repo for ${worker}.`);
  }
  if (live.tag && !unit.tag && !(creating === "outpost" && live.reserved)) {
    throw new DeploymentRejected(`Untracked Worker for ${worker}.`);
  }
  if (live.trigger && !unit.trigger && !(creating === "build" && live.gated)) {
    throw new DeploymentRejected(`Untracked trigger for ${worker}.`);
  }
};

const inspectOutpost = async (job: Deployment, services: Services, unit: Unit, desired?: { hash: string }) => {
  const { target, repo } = job;
  const { token, journal } = services;
  const { worker } = unit;
  const receipt = await journal({ op: "read", worker });
  const deleting = receipt.state === "deleting";
  const adopting = job.action === "adopt";
  if (desired && deleting) throw new Error(`Finish removing ${worker} before redeploying it.`);
  if (!desired && adopting) throw new Error("Adoption would remove a recorded outpost.");
  Object.assign(unit, receipt.pins);

  // Legacy builds have no version tag and can clear the source hash before the first binding snapshot.
  const importing = adopting && !receipt.pins && receipt.source?.kind !== "pushed";
  if (importing) {
    const tag = (await getWorker(token, target, worker))?.id;
    if (!tag) throw new Error(`Missing Worker for ${worker}.`);
    await journal({ op: "checkIdle", worker, builds: await idle(token, target, worker, tag) });
    if (!unit.creating) unit.tag ??= tag;
  }
  const live = await inspect(token, target, repo, deleting ? { ...unit, trigger: undefined } : unit);
  if (live.trigger && unit.trigger && live.trigger !== unit.trigger) throw new DeploymentRejected(`Changed trigger for ${worker}.`);
  if (!deleting && ((unit.appId && !live.appId) || (unit.tag && !live.tag) || (unit.repoId && !live.artifact))) {
    throw new Error(`A recorded resource for ${worker} is missing.`);
  }
  const legacy = (importing || receipt.source?.kind === "imported") && receipt.state !== "staging" && !unit.creating;
  if (live.trigger && !live.gated && !legacy) throw new DeploymentRejected(`The deployment command for ${worker} changed.`);
  if (adopting) requireComplete(worker, live);
  if (!adopting || unit.creating) checkTracked(unit, live);

  const bindings = newBindings(worker, live, receipt, importing);
  if (bindings || importing) {
    const imported = adopting ? desired?.hash : undefined;
    const saved = await journal({ op: "pin", worker, pins: bindings ?? {}, imported });
    Object.assign(unit, saved.pins);
  }
  if (desired) return live;

  if (receipt.state === "staging") await verifyHead(services, target, live, receipt.intent);
  const builds = live.tag ? await idle(token, target, worker, live.tag) : [];
  await journal({ op: "checkIdle", worker, builds });
};

const preflight = async (job: Deployment, services: Services, graph: Map<string, Unit>) => {
  const { target, repo } = job;
  const { token, journal } = services;
  for (const tracked of job.tracked ?? []) {
    const { worker } = tracked;
    if (graph.has(worker)) continue;
    const live = await inspect(token, target, repo, tracked);
    if (live.artifact || live.tag) throw new DeploymentRejected(`Missing deployment state for ${worker}. Restore the outpost store.`);
    if ((await journal({ op: "read", worker })).state === "deleting") await journal({ op: "forget", worker });
  }
  const desired = job.action === "adopt" ? job.inventory : job.action === "deploy" ? job.sources : [];
  const wanted = new Map(desired.map((source) => [source.worker, source]));
  if (wanted.size !== desired.length) throw new DeploymentRejected("Duplicate outpost Worker.");
  for (const { worker, container } of desired) {
    await checkName(target, repo, { worker, container });
    if (!graph.has(worker)) graph.set(worker, { worker, container, owner: `factory-${crypto.randomUUID().replaceAll("-", "")}` });
  }
  const verified = new Map<string, Observed>();
  for (const unit of graph.values()) {
    const live = await inspectOutpost(job, services, unit, wanted.get(unit.worker));
    if (live?.trigger && !unit.creating) verified.set(unit.worker, live);
  }
  return { desired, verified };
};

/** Source files and credentials stay in the closure. Notation persists even hidden params. */
export const reconcile = async (job: Deployment, services: Services, runtime: NodeDurableRuntime) => {
  const { token, journal } = services;
  const { target, repo } = job;
  const { accountId, namespace } = target;
  if (job.action === "deploy") for (const source of job.sources) recordSecretValue(source.publishKey);
  const graph = await readGraph(runtime, target, repo);
  if (job.action === "retry") {
    const unit = graph.get(job.build.worker);
    if (!unit) return [];
    return publish(job, services, unit, job.build);
  }
  if (!["adopt", "deploy", "destroy"].includes(job.action)) throw new Error("Unknown outpost operation.");
  const { desired, verified } = await preflight(job, services, graph);
  const mutating = () => {
    if (job.action === "adopt") throw new Error("Adoption cannot create, change or delete outpost resources.");
  };
  // All three resources read the same verified snapshot. Writes always check the live target again.
  const observe = (worker: string) => verified.get(worker) ?? inspect(token, target, repo, graph.get(worker)!);
  const artifactFor = (worker: string) => verified.get(worker)?.artifact ?? getRepo(token, accountId, namespace, worker);

  const removing = new Set<string>();
  const beginRemoval = async (worker: string, tag?: string) => {
    mutating();
    if (removing.has(worker)) return;
    const builds = tag ? await idle(token, target, worker, tag) : [];
    await journal({ op: "deleting", worker, builds });
    removing.add(worker);
  };

  const Artifact = defineResource<{
    Key: ArtifactKey; CreateParams: Location; UpdateParams: {}; ReadResult: {};
  }>({ type: types.artifact, provider }).defineSchema({
    ...location, RepoId: assigned,
  }).defineOperations({
    find: async ({ Worker, Owner }) => {
      const artifact = await artifactFor(Worker);
      if (!artifact) return missing(Worker);
      const unit = graph.get(Worker)!;
      if (job.action !== "adopt" && !unit.repoId && artifact.description !== Owner) throw new DeploymentRejected(`Untracked repo ${Worker}.`);
      return { RepoId: checkedRepo(target, Worker, artifact, unit.repoId).id };
    },
    create: async ({ Worker, Owner }) => {
      mutating();
      return create(async () => {
        const artifact = checkedRepo(target, Worker, await createRepo(token, accountId, namespace, Worker, Owner));
        return { RepoId: artifact.id };
      });
    },
    read: async ({ Worker, RepoId }) => {
      const artifact = await artifactFor(Worker);
      if (!artifact) throw new Error(`The recorded Artifacts repo ${Worker} is missing.`);
      checkedRepo(target, Worker, artifact, RepoId);
      return {};
    },
    delete: async ({ Worker, RepoId }) => {
      const live = await inspect(token, target, repo, { ...graph.get(Worker)!, repoId: RepoId, tag: undefined, trigger: undefined, namespaceId: undefined });
      if (live.tag) throw new Error(`A Worker still uses ${Worker}.`);
      await beginRemoval(Worker);
      if (live.artifact) await deleteRepo(token, accountId, namespace, Worker);
    },
  });

  const Worker = defineResource<{
    Key: WorkerKey; CreateParams: ArtifactKey; UpdateParams: {}; ReadResult: {};
  }>({ type: types.outpost, provider }).defineSchema({
    ...location, RepoId: key, Tag: assigned,
  }).defineOperations({
    find: async ({ Worker }) => {
      const live = await observe(Worker);
      if (!live.tag) return missing(Worker);
      if (job.action !== "adopt" && !graph.get(Worker)!.tag && !live.reserved) throw new DeploymentRejected(`Untracked Worker ${Worker}.`);
      return { Tag: live.tag };
    },
    create: async ({ Worker, Owner }) => {
      mutating();
      return create(async () => ({ Tag: await reserveWorker(token, target, Worker, Owner) }));
    },
    read: async ({ Worker, Tag }) => {
      const live = await observe(Worker);
      if (!live.tag) throw new Error(`The recorded Worker ${Worker} is missing.`);
      if (live.tag !== Tag) throw new DeploymentRejected(`The recorded Worker ${Worker} changed.`);
      return {};
    },
    delete: async ({ Worker, Tag }) => {
      await beginRemoval(Worker, Tag);
      await deleteWorker(token, target, repo, { ...graph.get(Worker)!, tag: Tag, trigger: undefined });
    },
  });

  const Build = defineResource<{
    Key: BuildKey; CreateParams: WorkerKey; UpdateParams: {}; ReadResult: {};
  }>({ type: types.build, provider }).defineSchema({
    ...location, RepoId: key, Tag: key, Trigger: assigned,
  }).defineOperations({
    find: async ({ Worker }) => {
      const live = await observe(Worker);
      if (!live.trigger) return missing(Worker);
      if (job.action !== "adopt" && !live.gated) throw new DeploymentRejected(`Untracked trigger for ${Worker}.`);
      return { Trigger: live.trigger };
    },
    create: async ({ Worker, Owner, Tag, RepoId }) => {
      if (job.action !== "deploy") throw new Error("Only deploy can configure a new build.");
      const unit = { ...graph.get(Worker)!, repoId: RepoId, tag: Tag };
      const source = job.sources.find(({ worker }) => worker === Worker)!;
      const live = await inspect(token, target, repo, unit);
      if (live.reserved) await uploadPlaceholder(token, target, Tag);
      // Workers Builds needs main before we can connect it. Publish resumes this commit after Notation records the trigger.
      await stageSource(job, services, unit, source, live);
      return create(async () => {
        await createTrigger(token, target, Worker, Tag, RepoId, publicationSettings(Owner, source));
        const live = requireComplete(Worker, await inspect(token, target, repo, unit));
        if (!live.gated) throw new Error(`Unverified trigger for ${Worker}.`);
        verified.set(Worker, live);
        return { Trigger: live.trigger };
      });
    },
    read: async ({ Worker, RepoId, Tag, Trigger }) => {
      const unit = graph.get(Worker)!;
      const live = job.action === "adopt"
        ? await inspect(token, target, repo, { ...unit, repoId: RepoId, tag: Tag, trigger: Trigger })
        : await observe(Worker);
      if (live.trigger !== Trigger) throw new DeploymentRejected(`The trigger for ${Worker} changed.`);
      if (live.appId !== unit.appId || live.namespaceId !== unit.namespaceId) throw new DeploymentRejected(`The bindings for ${Worker} changed during deployment.`);
      return {};
    },
    delete: async ({ Worker, Tag, Trigger }) => {
      const unit = graph.get(Worker)!;
      const live = await inspect(token, target, repo, { ...unit, trigger: undefined });
      if (live.appId !== unit.appId || live.namespaceId !== unit.namespaceId) throw new DeploymentRejected(`The bindings for ${Worker} changed during deletion.`);
      if (!live.trigger) return;
      if (live.trigger !== Trigger) throw new DeploymentRejected(`The trigger for ${Worker} changed.`);
      await beginRemoval(Worker, Tag);
      await cloudflareOrNone(token, "DELETE", `/accounts/${accountId}/builds/triggers/${encodeURIComponent(Trigger)}`);
    },
  });

  const scope = await deploymentScope(target, repo);
  const { resources } = await collectResourceGraph(() => {
    for (const { worker, container } of desired) {
      const config = {
        AccountId: accountId, Namespace: namespace, Repo: repo.toLowerCase(), Worker: worker, Container: container, Owner: graph.get(worker)!.owner,
      };
      const artifact = new Artifact(`artifact:${worker}`, { config });
      const RepoId = artifact.outputRef("RepoId");
      const script = new Worker(`outpost:${worker}`, { config: { ...config, RepoId } });
      new Build(`build:${worker}`, { config: { ...config, RepoId, Tag: script.outputRef("Tag") } });
    }
  }, { scope });
  await runHoldingDeployment({
    runtime, resources, registry: createResourceRegistry([Artifact, Worker, Build]), executionId: crypto.randomUUID(),
    ...(job.action === "destroy" ? { workflowId: "destroy" as const } : { workflowId: "deploy" as const }),
    params: { concurrency: 1, maxOperationAttempts: 3 },
  });
  const retained = new Set(desired.map(({ worker }) => worker));
  for (const worker of graph.keys()) {
    if (!retained.has(worker)) await journal({ op: "forget", worker });
  }
  const builds: WatchedBuild[] = [];
  if (job.action === "deploy") {
    const recorded = await readGraph(runtime, target, repo);
    for (const source of job.sources) {
      builds.push(...await publish(job, services, recorded.get(source.worker)!, source, verified.get(source.worker)));
    }
  }
  if (job.action === "destroy" && (await runtime.state.values()).length) throw new Error(`Incomplete cleanup of ${repo}.`);
  return builds;
};
