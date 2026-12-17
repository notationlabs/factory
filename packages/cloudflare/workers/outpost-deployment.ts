import { DurableObject } from "cloudflare:workers";
import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { getTrigger, listBuilds, startBuild } from "../lib/builds.ts";
import { sha256 } from "../lib/sha256.ts";
import { reconcile, type StateStore } from "./notation.ts";
import { type ContainerSource, outpostResources, type Publications } from "./outpost-resources.ts";
import { type OutpostSettings, settingsOf } from "./outpost-settings.ts";
import type { KVNamespace, SecretsStoreSecret } from "./types.ts";

export type DeploymentEnv = {
  FACTORY_KV: KVNamespace;
  FACTORY_ROOT_KEY: SecretsStoreSecret;
  /** A user API token, since the Workers Builds API refuses account tokens. */
  CLOUDFLARE_BUILDS_TOKEN: SecretsStoreSecret;
  /** The token of the state store in the outpost settings, if it has one. */
  OUTPOST_STATE_TOKEN?: SecretsStoreSecret;
  /** The KV key of the outpost settings. */
  OUTPOST_SETTINGS_KEY: string;
};

/** The last push of a container's source, and the build of it. */
type Publication = {
  container: string;
  worker: string;
  tag: string;
  hash: string;
  commit: string;
  /** The code host's commit that `.factory/` was read at, which the build's check is on. */
  ref: string;
  since: number;
  /** When to start a build through the API. Without it, the push started the build. */
  startAt?: number;
  /** The build that the API started. It may not carry the pushed commit. */
  build?: string;
  /** The build's page, once the build has been reported as in progress. */
  url?: string;
  retried?: boolean;
  outcome?: "success" | "failure" | "cancelled";
};

type Report = Pick<BuildReport, "ref" | "container" | "state" | "url" | "summary"> & { at: number };

const PUBLICATION = "publication/";
const REPORT = "report/";

const POLL_MS = 30_000;

/** How long after a deploy the first poll is, so that the router has written the builds' queued checks. */
const FIRST_POLL_MS = 5_000;

/** How long a build may take to start and finish before it counts as failed. */
const GIVE_UP_MS = 2 * 60 * 60 * 1000;

/** How long a report is retried for. */
const REPORT_GIVE_UP_MS = 60 * 60 * 1000;

const REPORT_TTL_MS = 5 * 60 * 1000;

/** How long to wait before a failed build starts again, so that a short outage on Cloudflare's side can pass. */
const RETRY_DELAY_MS = 2 * 60 * 1000;

/** The KV key of a repo's outpost Workers by container id, from before Notation kept their state. */
const legacyWorkersKey = (repo: string) => `outpost-workers/${repo.toLowerCase()}`;

const buildUrl = (accountId: string, worker: string, uuid: string) =>
  `https://dash.cloudflare.com/${accountId}/workers/services/view/${worker}/production/builds/${uuid}`;

/**
 * Deploys a repo's outpost with Notation, and reports its builds to the
 * router's `/builds` route. The deployer hosts one object for each repo.
 */
export class OutpostDeployment extends DurableObject<DeploymentEnv> {
  #work: Promise<unknown> | undefined;

  /** Runs one deploy or poll at a time. */
  async #exclusive<T>(task: () => Promise<T>): Promise<T> {
    while (this.#work) await this.#work.catch(() => {});
    const work = task();
    this.#work = work;
    try {
      return await work;
    } finally {
      this.#work = undefined;
    }
  }

  /** Deploys the repo's containers, and deletes those that aren't in `sources`. Resolves to the containers whose builds haven't started yet. */
  deploy(repo: string, ref: string, sources: ContainerSource[]): Promise<string[]> {
    return this.#exclusive(async () => {
      const hashes = await Promise.all(sources.map(async ({ worker, files, executables }) => {
        const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
        return [worker, await sha256(JSON.stringify([entries, executables]))] as const;
      }));
      await this.ctx.storage.put("repo", repo);
      try {
        await this.#reconcile(repo, ref, sources, hashes);
        // The router drops the logs of removed containers after this, so their last reports go first.
        await this.#deliver();
      } finally {
        await this.#schedule(FIRST_POLL_MS);
      }
      return (await this.#publications()).filter((p) => p.ref === ref && !p.outcome && !p.url).map((p) => p.container);
    });
  }

  /** Deletes everything that was deployed for the repo. */
  destroy(repo: string): Promise<void> {
    return this.#exclusive(async () => {
      await this.#reconcile(repo);
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  async #reconcile(repo: string, ref = "", sources: ContainerSource[] = [], hashes?: (readonly [worker: string, hash: string])[]) {
    const settings = await settingsOf(this.env);
    const { registry, declareWorker, declareOutpost } = outpostResources({
      token: await this.env.CLOUDFLARE_BUILDS_TOKEN.get(),
      settings,
      kv: this.env.FACTORY_KV,
      sources: new Map(sources.map((source) => [source.worker, source])),
      publications: this.#publisher(ref, sources),
    });
    const store = await this.#store(settings);
    const deploymentId = `${settings.prefix}:${repo.toLowerCase()}`;

    // Declaring the Workers of an outpost from before Notation kept its state
    // makes Notation take them over, so that it deletes those of removed containers.
    if (!(await this.ctx.storage.get("adopted"))) {
      const legacy = (await this.env.FACTORY_KV.get(legacyWorkersKey(repo), "json")) as Record<string, string> | null;
      if (legacy) await reconcile(store, deploymentId, registry, () => Object.values(legacy).forEach(declareWorker));
      await this.ctx.storage.put("adopted", true);
      if (legacy) await this.env.FACTORY_KV.delete(legacyWorkersKey(repo));
    }
    await reconcile(store, deploymentId, registry, hashes && (() => hashes.forEach(([worker, hash]) => declareOutpost(worker, hash))));
  }

  async #store({ state }: OutpostSettings): Promise<StateStore> {
    if (!state) throw new Error("The deployer has no state store for outposts. Set its `state` option, and run `factory infra up`.");
    if (state === "sqlite") return { storage: this.ctx.storage as Extract<StateStore, { storage: unknown }>["storage"] };
    if (!this.env.OUTPOST_STATE_TOKEN) throw new Error("The deployer has no token for its state store. Run `factory infra up`.");
    return { url: state.url, token: await this.env.OUTPOST_STATE_TOKEN.get() };
  }

  #publisher(ref: string, sources: ContainerSource[]): Publications {
    const get = (worker: string) => this.ctx.storage.get(PUBLICATION + worker) as Promise<Publication | undefined>;
    return {
      hash: async (worker) => {
        const last = await get(worker);
        return last && (last.outcome === "failure" || last.outcome === "cancelled") ? "" : last?.hash;
      },
      pushed: async (worker, push) => {
        const last = await get(worker);
        if (last && !last.outcome && last.ref !== ref) {
          await this.#report(last, { state: "cancelled", summary: "A newer source replaced this build." });
        }
        const { container } = sources.find((source) => source.worker === worker)!;
        await this.#save({ container, worker, ref, since: Date.now(), ...push });
      },
      build: async (worker) => {
        const last = await get(worker);
        if (last) await this.#save({ ...last, startAt: Date.now() });
      },
      forget: async (worker) => {
        const last = await get(worker);
        if (last && !last.outcome) await this.#report(last, { state: "cancelled", summary: "The container was removed or replaced." });
        await this.ctx.storage.delete(PUBLICATION + worker);
      },
    };
  }

  async #publications(): Promise<Publication[]> {
    return [...((await this.ctx.storage.list({ prefix: PUBLICATION })) as Map<string, Publication>).values()];
  }

  #save(publication: Publication) {
    return this.ctx.storage.put(PUBLICATION + publication.worker, publication);
  }

  async #schedule(delay: number) {
    const building = (await this.#publications()).some(({ outcome }) => !outcome);
    const reports = (await this.ctx.storage.list({ prefix: REPORT, limit: 1 })).size;
    if (building || reports) await this.ctx.storage.setAlarm(Date.now() + delay);
  }

  async alarm() {
    // A deploy polls when it ends.
    if (!this.#work) {
      await this.#exclusive(async () => {
        for (const publication of await this.#publications()) {
          if (publication.outcome) continue;
          try {
            await this.#poll(publication);
          } catch (error) {
            console.error(JSON.stringify({ worker: publication.worker, commit: publication.commit, error: String(error) }));
            if (Date.now() - publication.since > GIVE_UP_MS) {
              await this.#finish(publication, "failure", `Factory couldn't follow the build: ${String(error)}`);
            }
          }
        }
        await this.#deliver();
      }).catch((error) => console.error(JSON.stringify({ error: String(error) })));
    }
    await this.#schedule(POLL_MS);
  }

  /**
   * Starts the build of `publication` if it's due, and reports it once it
   * runs and once it stops. A build that fails or is terminated starts again
   * once, after RETRY_DELAY_MS. Only a failure of the second build is
   * reported as a failure.
   */
  async #poll(publication: Publication) {
    const { accountId } = await settingsOf(this.env);
    const token = await this.env.CLOUDFLARE_BUILDS_TOKEN.get();
    const { worker, tag, startAt, retried } = publication;
    if (startAt !== undefined) {
      if (Date.now() < startAt) return;
      const trigger = await getTrigger(token, accountId, tag);
      if (!trigger) throw new Error(`Workers Builds has no build trigger for ${worker}.`);
      const build = await startBuild(token, accountId, trigger);
      // Without the new build's uuid, it can't be told apart from the failed build of the same commit.
      if (!build && retried) return this.#finish(publication, "failure", "The build failed, and Workers Builds didn't start it again.");
      return this.#save({ ...publication, build, startAt: undefined, url: undefined, since: Date.now() });
    }
    const build = (await listBuilds(token, accountId, tag)).find((b) =>
      publication.build ? b.build_uuid === publication.build : b.build_trigger_metadata?.commit_hash === publication.commit,
    );
    if (build?.status !== "stopped") {
      if (Date.now() - publication.since > GIVE_UP_MS) return this.#finish(publication, "failure", "The build didn't finish within 2 hours.");
      if (!build || publication.url) return;
      const url = buildUrl(accountId, worker, build.build_uuid);
      await this.#report(publication, { state: "in_progress", url });
      return this.#save({ ...publication, url });
    }
    const url = buildUrl(accountId, worker, build.build_uuid);
    const { build_outcome: outcome } = build;
    const summary = `Workers Builds: ${outcome ?? "no outcome"}.`;
    if ((outcome === "fail" || outcome === "terminated") && !retried) {
      await this.#report(publication, {
        state: "in_progress",
        url,
        summary: `${summary} The deployer will start the build again in ${RETRY_DELAY_MS / 60_000} minutes.`,
      });
      return this.#save({ ...publication, url, startAt: Date.now() + RETRY_DELAY_MS, retried: true });
    }
    return this.#finish({ ...publication, url }, outcome === "success" || outcome === "cancelled" ? outcome : "failure", summary);
  }

  async #finish(publication: Publication, outcome: NonNullable<Publication["outcome"]>, summary: string) {
    await this.#report(publication, { state: outcome, summary, ...(publication.url && { url: publication.url }) });
    await this.#save({ ...publication, outcome });
  }

  /** Queues a report. It replaces a report of the same container and commit that hasn't been delivered. */
  #report({ worker, container, ref }: Publication, fields: Pick<Report, "state" | "url" | "summary">) {
    return this.ctx.storage.put(`${REPORT}${worker}/${ref}`, { ref, container, ...fields, at: Date.now() } satisfies Report);
  }

  /** Posts the queued reports. Those that fail stay queued for the next poll. */
  async #deliver() {
    const reports = (await this.ctx.storage.list({ prefix: REPORT })) as Map<string, Report>;
    if (!reports.size) return;
    const repo = (await this.ctx.storage.get("repo")) as string;
    const { router } = await settingsOf(this.env);
    const rootKey = await this.env.FACTORY_ROOT_KEY.get();
    for (const [key, { at, ...fields }] of reports) {
      try {
        const report: BuildReport = { repo, ...fields, expires: Date.now() + REPORT_TTL_MS };
        const response = await fetch(`${router}/builds`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ report, signature: await signBuildReport(rootKey, report) }),
        });
        const text = await response.text();
        if (!response.ok) throw new Error(`The router refused the build report with status ${response.status}: ${text.slice(0, 500)}`);
        await this.ctx.storage.delete(key);
      } catch (error) {
        console.error(JSON.stringify({ repo, container: fields.container, ref: fields.ref, error: String(error) }));
        if (Date.now() - at > REPORT_GIVE_UP_MS) await this.ctx.storage.delete(key);
      }
    }
  }
}
