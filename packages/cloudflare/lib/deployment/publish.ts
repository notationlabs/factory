import { readFileSync } from "node:fs";
import { recordSecretValue } from "@notation/core";
import { repoToken, type Repo } from "./artifacts.ts";
import { publicationSettings, startBuild, updateTrigger } from "./builds.ts";
import { rejectedPost } from "./cloudflare-api.ts";
import type { Services } from "./deploy.ts";
import type { Unit } from "./graph.ts";
import { idle, inspect, type Observed, requireComplete } from "./ownership.ts";
import { canRetry, DeploymentRejected, publication, type Deployment, type Intent, type Source, type Target, type WatchedBuild } from "./protocol.ts";
import { gitRemote } from "./source-commit.ts";

const script = readFileSync(new URL("./factory-deploy.mjs", import.meta.url), "utf8");
type Job = Extract<Deployment, { action: "deploy" | "retry" }>;

const remoteFor = async (services: Services, target: Target, artifact: Repo) => {
  if (services.remote) return services.remote(artifact);
  const write = await repoToken(services.token, target.accountId, target.namespace, artifact.name);
  recordSecretValue(write);
  return gitRemote(artifact.remote, write);
};

export const verifyHead = async (services: Services, target: Target, live: Observed, intent: Intent) => {
  if (!live.artifact) throw new DeploymentRejected(`Missing Artifacts repo for ${intent.worker}.`);
  const remote = await remoteFor(services, target, live.artifact);
  checkHead(live, intent, await remote.head());
};

const checkHead = (live: Observed, intent: Intent, head: string | null) => {
  if (!live.artifact || live.artifact.id !== intent.repoId || live.tag !== intent.tag ||
    (intent.trigger && live.trigger !== intent.trigger)) throw new DeploymentRejected(`The interrupted build for ${intent.worker} belongs to a different deployment.`);
  if (head !== intent.previous && head !== intent.commit) throw new DeploymentRejected(`Unexpected Artifacts main for ${intent.worker}.`);
};

const contentsFor = (source: Source | WatchedBuild, saved?: Intent) => {
  const { worker } = source;
  if (saved?.retried && saved.previous) return { worker, commit: saved.previous };
  if ("files" in source) return { worker, files: { ...source.files, "factory-deploy.mjs": script }, executables: source.executables };
  return { worker, commit: source.commit };
};

export const stageSource = async (job: Job, services: Services, unit: Unit, source: Source | WatchedBuild, live: Observed) => {
  const { token, journal } = services;
  const { repo, target } = job;
  const { worker, container, owner, trigger } = unit;
  const { hash } = source;
  const receipt = await journal({ op: "read", worker });
  const pending = receipt.state === "staging" ? receipt.intent : undefined;
  const commit = publication(receipt)?.commit;
  const { artifact, tag } = live;
  if (!artifact || !tag) throw new Error(`Cannot read the publication target for ${worker}.`);
  if (live.trigger !== trigger || (unit.appId && !live.appId)) {
    throw new DeploymentRejected(`The publication target for ${worker} changed.`);
  }
  const remote = await remoteFor(services, target, artifact);
  const head = await remote.head();
  if (pending) {
    checkHead(live, pending, head);
    if (pending.owner !== owner) throw new DeploymentRejected(`The owner of ${worker} changed.`);
    if (pending.hash !== hash) {
      const restored = await journal({ op: "cancel", worker, commit: pending.commit, head });
      if (trigger && restored.source?.hash === hash) return;
    } else if (head === pending.commit) return pending;
  } else if ((commit && head !== commit) || (!trigger && head)) {
    throw new DeploymentRejected(`Artifacts main for ${worker} no longer matches the last Factory push.`);
  }

  const saved = pending?.hash === hash ? pending : undefined;
  const nonce = saved?.nonce ?? crypto.randomUUID();
  const timestamp = saved?.timestamp ?? Math.floor(Date.now() / 1000);
  const prepared = await remote.prepare(contentsFor(source, saved), nonce, timestamp);
  const intent = saved ?? {
    worker, container, owner, tag, trigger, repoId: artifact.id, repo, hash, nonce, timestamp,
    ref: job.action === "deploy" ? job.ref : job.build.ref,
    commit: prepared.commit, previous: head, retried: job.action === "retry",
  };
  if (prepared.commit !== intent.commit) throw new DeploymentRejected(`Cannot reproduce the interrupted commit for ${worker}.`);
  if (!saved) await journal({ op: "reserve", intent });
  const current = await inspect(token, target, repo, unit);
  if (!current.tag || current.reserved) throw new Error(`Cannot read the publication target for ${worker}.`);
  if (current.trigger !== trigger || (trigger && !current.gated) ||
      current.appId !== live.appId || current.namespaceId !== live.namespaceId) {
    throw new DeploymentRejected(`The publication target for ${worker} changed.`);
  }
  await prepared.push(head);
  return intent;
};

export const publish = async (job: Job, services: Services, unit: Unit, source: Source | WatchedBuild, verified?: Observed) => {
  const { worker, owner, trigger } = unit;
  const { token, journal } = services;
  const { target, repo } = job;
  const receipt = await journal({ op: "read", worker });
  if (receipt.state === "deleting" || !trigger) throw new DeploymentRejected(`Missing active trigger for ${worker}.`);
  if (job.action === "retry") {
    const prior = job.build;
    if (!canRetry(receipt, prior)) return [];
    if (prior.repoId !== unit.repoId || prior.tag !== unit.tag || prior.trigger !== trigger || prior.owner !== owner || prior.retried) {
      throw new DeploymentRejected(`The retry target for ${worker} changed.`);
    }
  } else if (receipt.state === "ready" && receipt.source?.hash === source.hash) {
    return [];
  }
  const identity = { ...unit, ...receipt.pins };
  const live = requireComplete(worker, verified ?? await inspect(token, target, repo, identity));
  if (!live.gated) {
    if (!("files" in source) || receipt.source?.kind !== "imported") throw new DeploymentRejected(`Unexpected trigger command for ${worker}.`);
    const builds = await idle(token, target, worker, live.tag);
    await journal({ op: "checkIdle", worker, builds });
    await updateTrigger(token, target.accountId, live.tag, publicationSettings(owner, source));
  }
  const intent = await stageSource(job, services, identity, source, live);
  if (!intent) return [];
  const { nonce, timestamp, previous, trigger: triggerAtPush, ...attempt } = intent;
  const build = { ...attempt, trigger };
  await journal({ op: "accept", build });
  // Only the first push precedes trigger creation. The watch owns retries once it accepts the commit.
  if (!triggerAtPush) {
    try {
      await startBuild(token, target.accountId, trigger, attempt.commit);
    } catch (error) {
      if (!rejectedPost(error)) throw error;
      await journal({ op: "rejected", worker, commit: attempt.commit });
    }
  }
  return [build];
};
