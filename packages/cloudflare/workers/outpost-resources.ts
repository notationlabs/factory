import { createResourceRegistry } from "@notation/reconciler";
import { defineResource, ResourceNotFoundError, ResourceOperationPendingError } from "@notation/resource";
import * as v from "valibot";
import { createRepo, deleteRepo, getRepo, repoToken } from "../lib/artifacts.ts";
import { cancelBuild, createTrigger, deleteTrigger, getTrigger, listBuilds, registerBuildToken } from "../lib/builds.ts";
import { CloudflareApiError } from "../lib/cloudflare-api.ts";
import { createPlaceholder, deleteContainerApplications, deleteOutpostWorker, getWorkerTag } from "../lib/outpost-workers.ts";
import type { OutpostSettings } from "./outpost-settings.ts";
import { pushSource } from "./source-commit.ts";
import type { KVNamespace } from "./types.ts";

/** What a container's outpost Worker is built from. */
export type ContainerSource = {
  container: string;
  /** The name of the outpost Worker and its Artifacts repo. */
  worker: string;
  files: Record<string, string>;
  executables: string[];
  /** The hash of `files` and `executables`. */
  hash: string;
};

/** The last source that was pushed for each outpost Worker. */
export interface Publications {
  /** The hash of the Worker's last source, or "" if its build failed or was cancelled, so that the next deploy pushes it again. */
  hash(worker: string): Promise<string | undefined>;
  /** Records a push, whose build replaces the Worker's last one. */
  pushed(worker: string, push: { tag: string; hash: string; commit: string }): Promise<void>;
  /** Schedules a build of the last push through the API, for a push that came before the Worker had a trigger. */
  build(worker: string): Promise<void>;
  /** Deletes the record of the Worker's last push, and reports its build as cancelled if it hasn't finished. */
  forget(worker: string): Promise<void>;
}

const provider = "@notation/factory-cloudflare";
const key = { propertyType: "param", presence: "required", immutable: true, secondaryKey: true, value: v.string() } as const;
const assigned = { propertyType: "computed", presence: "required", primaryKey: true, value: v.string() } as const;

const found = <T>(value: T | undefined, what: string): T => {
  if (value === undefined) throw new ResourceNotFoundError(`There's no ${what}.`);
  return value;
};

/**
 * The resources of a container's outpost. Each one depends on those before it:
 * 1. The Artifacts repo, which holds the source of the Worker.
 * 2. The Worker, which is a placeholder until its first build deploys.
 * 3. The source, which is pushed to the repo when its hash changes.
 * 4. The trigger, which builds each push. It comes after the source, because
 *    Workers Builds refuses a repo with no `main` branch.
 */
export const outpostResources = (
  { token, settings: { accountId, namespace, compatibilityDate }, kv, sources, publications }: {
    token: string;
    settings: OutpostSettings;
    kv: KVNamespace;
    sources: Map<string, ContainerSource>;
    publications: Publications;
  },
) => {
  /**
   * Cancels the Worker's builds, since a running build could still deploy the
   * Worker. Throws an error that makes Notation retry the operation until the
   * builds have stopped.
   */
  const stopBuilds = async (tag: string) => {
    const running = (await listBuilds(token, accountId, tag)).filter(({ status }) => status !== "stopped");
    if (!running.length) return;
    for (const { build_uuid } of running) {
      await cancelBuild(token, accountId, build_uuid).catch((error) => {
        // The build may have stopped since it was listed.
        if (!(error instanceof CloudflareApiError && [400, 404, 409].includes(error.status))) throw error;
      });
    }
    throw new ResourceOperationPendingError("A build of the outpost Worker is still running", { retryAfterMs: 5000 });
  };

  // Notation creates the triggers in parallel. They share this promise, so that
  // the token is registered only once.
  let buildToken: Promise<string> | undefined;

  const push = async (worker: string, tag: string, hash: string) => {
    await stopBuilds(tag);
    const source = sources.get(worker)!;
    const repo = await getRepo(token, accountId, namespace, worker);
    if (!repo) throw new Error(`The Artifacts repo ${worker} doesn't exist.`);
    const commit = await pushSource(repo.remote, await repoToken(token, accountId, namespace, worker), source);
    await publications.pushed(worker, { tag, hash, commit });
  };

  const Repo = defineResource<{
    Key: { Name: string; Id: string };
    CreateParams: { Name: string };
    UpdateParams: {};
    ReadResult: {};
  }>({ type: "cloudflare/outposts/Repo", provider, readLagsCreate: true })
    .defineSchema({ Name: key, Id: assigned } as const)
    .defineOperations({
      find: async ({ Name }) => ({ Id: found(await getRepo(token, accountId, namespace, Name), `Artifacts repo ${Name}`).id }),
      create: async ({ Name }) => ({ Id: (await createRepo(token, accountId, namespace, Name)).id }),
      read: async ({ Name, Id }) => {
        const repo = await getRepo(token, accountId, namespace, Name);
        found(repo?.id === Id ? repo : undefined, `Artifacts repo ${Name}`);
        return {};
      },
      // Artifacts answers before it has deleted the repo, and the name can't be
      // used again until it has. So Notation calls this until the repo is gone,
      // with a `context` after the first call.
      delete: async ({ Name }, _state, context) => {
        if (!context) await deleteRepo(token, accountId, namespace, Name);
        if (await getRepo(token, accountId, namespace, Name)) {
          throw new ResourceOperationPendingError(`Artifacts is still deleting the repo ${Name}`, {
            retryAfterMs: 2000,
            callbackContext: { deleted: true },
          });
        }
      },
    });

  const Worker = defineResource<{
    Key: { Name: string; Tag: string };
    CreateParams: { Name: string };
    UpdateParams: {};
    ReadResult: {};
  }>({ type: "cloudflare/outposts/Worker", provider, readLagsCreate: true })
    .defineSchema({ Name: key, Tag: assigned } as const)
    .defineOperations({
      find: async ({ Name }) => ({ Tag: found(await getWorkerTag(token, accountId, Name), `Worker ${Name}`) }),
      create: async ({ Name }) => {
        // A Worker that was deleted outside Factory leaves its container
        // application, and Wrangler won't give that to the new Worker.
        await deleteContainerApplications(token, accountId, Name);
        return { Tag: await createPlaceholder(token, accountId, Name, compatibilityDate) };
      },
      read: async ({ Name, Tag }) => {
        const tag = await getWorkerTag(token, accountId, Name);
        found(tag === Tag ? tag : undefined, `Worker ${Name}`);
        return {};
      },
      delete: async ({ Name, Tag }) => {
        await stopBuilds(Tag);
        await deleteOutpostWorker(token, accountId, Name);
      },
    });

  const Source = defineResource<{
    Key: { Worker: string; RepoId: string; Tag: string };
    CreateParams: { Worker: string; RepoId: string; Tag: string; Hash: string };
    UpdateParams: { Hash: string };
    ReadResult: { Hash: string };
  }>({ type: "cloudflare/outposts/Source", provider })
    .defineSchema({
      Worker: { propertyType: "param", presence: "required", immutable: true, primaryKey: true, value: v.string() },
      RepoId: key,
      Tag: key,
      // Params are saved in the state, so this is only the hash. `push` reads
      // the files from `sources`.
      Hash: { propertyType: "param", presence: "required", value: v.string() },
    } as const)
    .defineOperations({
      create: async ({ Worker, Tag, Hash }) => push(Worker, Tag, Hash),
      read: async ({ Worker }) => ({ Hash: found(await publications.hash(Worker), `source pushed for ${Worker}`) }),
      update: async ({ Worker, Tag }, _patch, { Hash }) => push(Worker, Tag, Hash),
      delete: async ({ Worker }) => publications.forget(Worker),
    });

  const Trigger = defineResource<{
    Key: { Worker: string; RepoId: string; Tag: string; Id: string };
    CreateParams: { Worker: string; RepoId: string; Tag: string };
    UpdateParams: {};
    ReadResult: {};
  }>({ type: "cloudflare/outposts/Trigger", provider, readLagsCreate: true })
    .defineSchema({ Worker: key, RepoId: key, Tag: key, Id: assigned } as const)
    .defineOperations({
      find: async ({ Worker, Tag }) => ({ Id: found(await getTrigger(token, accountId, Tag), `build trigger for ${Worker}`) }),
      create: async ({ Worker, RepoId, Tag }) => {
        // The build is scheduled before the trigger exists. Otherwise a deploy
        // that's cut off in between would leave a trigger and no build.
        await publications.build(Worker);
        buildToken ??= registerBuildToken(token, accountId, kv);
        await createTrigger(token, { accountId, namespace, tag: Tag, repoId: RepoId, repoName: Worker, buildToken: await buildToken });
        const id = await getTrigger(token, accountId, Tag);
        if (!id) throw new Error(`Workers Builds has no build trigger for ${Worker}.`);
        return { Id: id };
      },
      read: async ({ Worker, Tag, Id }) => {
        const id = await getTrigger(token, accountId, Tag);
        found(id === Id ? id : undefined, `build trigger for ${Worker}`);
        return {};
      },
      delete: async ({ Id }) => void (await deleteTrigger(token, accountId, Id)),
    });

  /** Declares a Worker and its repo without a source, which is enough for Notation to take over or delete them. */
  const declareWorker = (name: string) => {
    const repo = new Repo(`repo:${name}`, { config: { Name: name } });
    const worker = new Worker(`worker:${name}`, { config: { Name: name } });
    worker.dependOn(repo);
    return { repo, worker };
  };

  const declareOutpost = ({ worker: name, hash }: ContainerSource) => {
    const { repo, worker } = declareWorker(name);
    const config = { Worker: name, RepoId: repo.outputRef("Id"), Tag: worker.outputRef("Tag") };
    const source = new Source(`source:${name}`, { config: { ...config, Hash: hash } });
    new Trigger(`trigger:${name}`, { config }).dependOn(source);
  };

  return { registry: createResourceRegistry([Repo, Worker, Source, Trigger]), declareWorker, declareOutpost };
};
