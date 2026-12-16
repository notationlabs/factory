import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { buildsFor, recoverStart, startBuild, startRejected } from "../lib/deployment/builds.ts";
import { inspect, requireComplete } from "../lib/deployment/ownership.ts";
import { BuildJournal, POLL_MS, receiptPrefix, type Stored, watchKey } from "./build-journal.ts";
import type { OutpostSettings } from "./outpost-settings.ts";

/** How long a build may take to start and finish before the deployer stops watching it. */
const GIVE_UP_MS = 2 * 60 * 60 * 1000;

const REPORT_TTL_MS = 5 * 60 * 1000;

/** How long the deployer waits before it starts a failed build again, so that a short outage on Cloudflare's side can pass. */
const RETRY_DELAY_MS = 2 * 60 * 1000;

const buildUrl = (accountId: string, worker: string, uuid: string) =>
  `https://dash.cloudflare.com/${accountId}/workers/services/view/${worker}/production/builds/${uuid}`;

// An RPC can arrive while the alarm is checking a receipt. Serialize journal
// changes, but let RPCs run while we wait for Workers Builds or the router.
export const journalQueue = () => {
  let tail = Promise.resolve();
  return <T>(change: () => Promise<T>) => {
    const result = tail.then(change);
    tail = result.then(() => {}, () => {});
    return result;
  };
};

export class BuildReports {
  readonly journal: BuildJournal;
  readonly settings: OutpostSettings;
  readonly token: string;
  readonly rootKey: string;
  readonly #serialize: ReturnType<typeof journalQueue>;

  constructor(journal: BuildJournal, settings: OutpostSettings, token: string, rootKey: string, serialize = journalQueue()) {
    this.journal = journal;
    this.settings = settings;
    this.token = token;
    this.rootKey = rootKey;
    this.#serialize = serialize;
  }

  async alarm() {
    for (const [key, build] of (await this.journal.storage.list()) as Map<string, Stored>) {
      if (key.startsWith(receiptPrefix)) continue;
      try {
        if (build.retryAt !== undefined) {
          if (Date.now() >= build.retryAt) await this.#retry(build);
          continue;
        }
        const next = await this.#poll(build);
        await this.#serialize(async () => {
          if (!next) await this.journal.storage.delete(key);
          else if (await this.journal.storage.get(key)) await this.journal.storage.put(key, next);
        });
      } catch (error) {
        console.error(JSON.stringify({ worker: build.worker, commit: build.commit, error: String(error) }));
        if (Date.now() - build.since > GIVE_UP_MS) {
          await this.#serialize(async () => {
            // The POST may have failed after we saved its start during this poll.
            const saved = await this.journal.storage.get(key) as Stored | undefined;
            if (!saved || saved.starting) return;
            await this.journal.failed(saved);
            await this.journal.storage.delete(key);
          });
        }
      }
    }
    const keys = (await this.journal.storage.list()) as Map<string, unknown>;
    if ([...keys.keys()].some((k) => !k.startsWith(receiptPrefix))) await this.journal.storage.setAlarm(Date.now() + POLL_MS);
  }

  /**
   * Reports the build of `watched` once it runs and once it stops. Resolves
   * to the build to keep watching, or `undefined` when it's done.
   *
   * A build that fails or is terminated is started again once, after
   * RETRY_DELAY_MS, unless a newer source has been pushed since. Only a
   * failure of the second build is reported as a failure.
   */
  async #poll(watched: Stored): Promise<Stored | undefined> {
    const { settings, token } = this;
    const builds = await buildsFor(token, settings.accountId, watched.tag);
    const build = builds.find((b) =>
      watched.build ? b.build_uuid === watched.build : b.build_trigger_metadata?.commit_hash === watched.commit,
    );
    const late = Date.now() - watched.since > GIVE_UP_MS;
    if (!build || build.status !== "stopped") {
      if (late) {
        await this.#serialize(() => this.journal.failed(watched));
        await this.#report(settings.router, watched, { state: "failure", summary: "The build didn't finish within 2 hours." });
        return undefined;
      }
      if (!build || watched.url) return watched;
      const url = buildUrl(settings.accountId, watched.worker, build.build_uuid);
      await this.#report(settings.router, watched, { state: "in_progress", url });
      return { ...watched, url };
    }
    const url = buildUrl(settings.accountId, watched.worker, build.build_uuid);
    const retryable = build.build_outcome === "fail" || build.build_outcome === "terminated";
    if (retryable && !watched.retried && (await this.journal.current(watched))) {
      await this.#report(settings.router, watched, {
        state: "in_progress",
        url,
        summary: `Workers Builds: ${build.build_outcome}. The deployer will start the build again in ${RETRY_DELAY_MS / 60_000} minutes.`,
      });
      return { ...watched, url, retryAt: Date.now() + RETRY_DELAY_MS };
    }
    const state = build.build_outcome === "success" ? "success" : build.build_outcome === "cancelled" ? "cancelled" : "failure";
    // Wrangler can publish the Worker before it finishes creating the application.
    const receipt = await this.journal.read(watched.worker);
    if (receipt?.pins?.trigger && !receipt.pins.appId && await this.journal.current(watched)) {
      const live = await inspect(token, settings, watched.repo, { ...watched, ...receipt.pins });
      if (live.namespaceId) await this.#serialize(async () => {
        if (await this.journal.current(watched)) await this.journal.handle({
          op: "pin", worker: watched.worker, pins: { appId: live.appId, namespaceId: live.namespaceId },
        });
      });
    }
    if (state !== "success") await this.#serialize(() => this.journal.failed(watched));
    await this.#report(settings.router, watched, { state, url, summary: `Workers Builds: ${build.build_outcome ?? "no outcome"}.` });
    return undefined;
  }

  /**
   * Starts the build of `watched` again, on the Artifacts repo's `main`.
   * If a newer source was pushed in the meantime, its own build is already
   * running, so this reports the failure instead.
   */
  async #retry(watched: Stored) {
    const { settings, token } = this;
    const superseded = async () => {
      await this.#report(settings.router, watched, {
        state: "failure",
        ...(watched.url && { url: watched.url }),
        summary: "The build failed, and a newer source is building.",
      });
      await this.#serialize(() => this.journal.storage.delete(watchKey(watched)));
    };
    if (!watched.starting && !await this.journal.current(watched)) return superseded();
    if (watched.starting && (!watched.repoId || !watched.trigger)) {
      throw new Error(`Cannot verify the interrupted retry for ${watched.worker} without its repo and trigger IDs.`);
    }
    const { accountId } = settings;
    const pins = (await this.journal.read(watched.worker))?.pins;
    const live = requireComplete(watched.worker, await inspect(token, settings, watched.repo, { ...pins, ...watched }));
    const { trigger, artifact: { id: repoId } } = live;
    if ((pins?.appId && !live.appId) || (pins?.tag && pins.tag !== live.tag) ||
      (pins?.trigger && pins.trigger !== trigger) || (pins?.repoId && pins.repoId !== repoId)) {
      throw new Error(`Cannot verify the retry target for ${watched.worker}.`);
    }
    const builds = await buildsFor(token, accountId, watched.tag);
    let uuid: string;
    if (watched.starting) {
      uuid = recoverStart(builds, watched.starting, trigger, watched.commit);
    } else {
      const starting = { since: Date.now(), before: builds.map((build) => build.build_uuid) };
      if (!await this.#serialize(() => this.journal.beginRetry({ ...watched, repoId, trigger, starting }))) return superseded();
      let started: string | undefined;
      try {
        started = await startBuild(token, accountId, trigger, watched.commit);
      } catch (error) {
        if (!startRejected(error)) throw error;
        await this.#serialize(() => this.journal.finishRetry(watched));
        return;
      }
      uuid = started ?? recoverStart(await buildsFor(token, accountId, watched.tag), starting, trigger, watched.commit);
    }
    const url = buildUrl(settings.accountId, watched.worker, uuid);
    if (!await this.#serialize(() => this.journal.finishRetry(watched, uuid, url))) return;
    console.log(JSON.stringify({ worker: watched.worker, commit: watched.commit, retrying: uuid }));
    // The build has started, so a failed report mustn't leave the watch to start another.
    await this.#report(settings.router, watched, { state: "in_progress", url, summary: "Retrying after a failed build." }).catch(
      (error) => console.error(JSON.stringify({ worker: watched.worker, commit: watched.commit, error: String(error) })),
    );
  }

  async #report(router: string, watched: Stored, fields: Pick<BuildReport, "state" | "url" | "summary">) {
    const report: BuildReport = {
      repo: watched.repo,
      ref: watched.ref,
      commit: watched.commit,
      container: watched.container,
      ...fields,
      expires: Date.now() + REPORT_TTL_MS,
    };
    const signature = await signBuildReport(this.rootKey, report);
    const response = await fetch(`${router}/builds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ report, signature }),
    });
    if (!response.ok) {
      throw new Error(`The router refused the build report with status ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    await this.#serialize(() => this.journal.complete(watched));
  }
}
