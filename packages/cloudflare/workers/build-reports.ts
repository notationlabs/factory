import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { buildsFor, matchesBuild } from "../lib/deployment/builds.ts";
import { inspect, newBindings } from "../lib/deployment/ownership.ts";
import { BuildJournal, CLAIM_MS, RETRY_DELAY_MS, type Stored, watchKey } from "./build-journal.ts";
import { canRetry, DeploymentRejected, publication } from "../lib/deployment/protocol.ts";
import { retryAt } from "./backoff.ts";
import type { OutpostSettings } from "./outpost-settings.ts";

const logError = (build: Stored, error: unknown) =>
  console.error(JSON.stringify({ worker: build.worker, commit: build.commit, error: String(error) }));

const MAX_REPORT_RETRIES = 8;
const REPORT_TTL_MS = 5 * 60_000;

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
  readonly retry: (build: Stored) => Promise<boolean>;

  constructor(
    journal: BuildJournal, settings: OutpostSettings, token: string, rootKey: string,
    serialize: ReturnType<typeof journalQueue>, retry: (build: Stored) => Promise<boolean>,
  ) {
    this.retry = retry;
    this.journal = journal;
    this.settings = settings;
    this.token = token;
    this.rootKey = rootKey;
    this.#serialize = serialize;
  }

  async alarm() {
    let due: Stored | undefined;
    for (const build of await this.journal.watches()) {
      try {
        if (build.terminal) {
          if (!build.retryAt || build.retryAt <= Date.now()) await this.#deliver(build, build.terminal);
        } else if (!build.retryAt) {
          await this.#poll(build);
        } else if (!canRetry(await this.journal.read(build.worker), build)) {
          await this.#cancel(build);
        } else if (build.retryAt > Date.now()) {
          await this.#queued(build);
        } else if (!due || build.retryAt < due.retryAt!) {
          due = build;
        }
      } catch (error) {
        logError(build, error);
      }
    }
    // Deliver reports before waiting for the serialized deployer. Handle at most one retry per alarm.
    if (due) await this.#dispatch(due).catch((error) => logError(due, error));
    await this.#serialize(() => this.journal.schedule());
  }

  #cancel(build: Stored) {
    return this.#finish(build, { state: "cancelled", url: build.url, summary: "A newer source superseded this build." });
  }

  async #dispatch(build: Stored) {
    let transient = false;
    try {
      if (await this.retry(build)) return;
    } catch (error) {
      logError(build, error);
      transient = true;
    }
    if (!canRetry(await this.journal.read(build.worker), build)) return this.#cancel(build);
    if (transient && (build.retries ?? 0) < 2) return this.#defer(build);
    await this.#finish(build, { state: "failure", url: build.url, summary: "Factory could not retry the failed build." });
  }

  async #defer(build: Stored) {
    const retries = build.retries ?? 0;
    await this.#serialize(() => this.journal.update(build, { retries: retries + 1, retryAt: retryAt(retries) }));
  }

  async #finish(watched: Stored, terminal: NonNullable<Stored["terminal"]>) {
    const saved = await this.#serialize(() => this.journal.update(watched, { terminal, retryAt: undefined, retries: 0 }));
    if (saved) await this.#deliver({ ...watched, retries: 0 }, terminal);
  }

  async #deliver(watched: Stored, terminal: NonNullable<Stored["terminal"]>) {
    if (terminal.state !== "success") await this.#serialize(() => this.journal.failed(watched));
    try {
      await this.#report(watched, terminal);
    } catch (error) {
      logError(watched, error);
      if ((watched.retries ?? 0) < MAX_REPORT_RETRIES) return this.#defer(watched);
      logError(watched, "Build check delivery retries exhausted.");
    }
    await this.#serialize(() => this.journal.storage.delete(watchKey(watched)));
  }

  async #poll(watched: Stored) {
    const { settings, token, journal } = this;
    const { worker, owner, build: uuid } = watched;
    if (owner && !uuid) {
      const receipt = await journal.read(worker);
      if (receipt?.state !== "ready" || publication(receipt)?.commit !== watched.commit) return this.#cancel(watched);
      if (Date.now() - watched.since >= CLAIM_MS) return this.#failure(watched, "No build claimed this commit within ten minutes.");
      return this.#queued(watched);
    }
    const builds = await buildsFor(token, settings.accountId, watched.tag);
    const build = builds.find((b) => matchesBuild(b, watched));
    if (!build) return this.#queued(watched);
    const url = buildUrl(settings.accountId, worker, build.build_uuid);
    if (build.status !== "stopped") {
      if (!watched.url) {
        await this.#report(watched, { state: "in_progress", url });
        await this.#serialize(() => journal.update(watched, { url }));
      }
      return;
    }
    if (owner && await journal.current(watched)) {
      try {
        const receipt = (await journal.read(worker))!;
        const live = await inspect(token, settings, watched.repo, { ...watched, ...receipt.pins });
        const pins = newBindings(worker, live, receipt);
        if (pins) await this.#serialize(async () => {
          if (await journal.current(watched)) await journal.handle({ op: "pin", worker, pins });
        });
      } catch (error) {
        if (!(error instanceof Error) || error.name !== DeploymentRejected.code) throw error;
        return this.#finish(watched, { state: "failure", url, summary: error.message });
      }
    }
    const summary = `Workers Builds: ${build.build_outcome ?? "no outcome"}.`;
    if (build.build_outcome === "fail" || build.build_outcome === "terminated") {
      return this.#failure(watched, summary, url);
    }
    const state = build.build_outcome === "success" ? "success" : build.build_outcome === "cancelled" ? "cancelled" : "failure";
    await this.#finish(watched, { state, url, summary });
  }

  async #queued(watched: Stored) {
    if (watched.queued || watched.url || watched.retried || !watched.owner) return;
    const summary = watched.retryAt ? "Cloudflare refused to start the build. Factory will retry in two minutes." : undefined;
    await this.#report(watched, { state: "queued", summary });
    await this.#serialize(() => this.journal.update(watched, { queued: true }));
  }

  async #failure(watched: Stored, summary: string, url?: string) {
    if (!watched.owner || watched.retried || !await this.journal.current(watched)) {
      return this.#finish(watched, { state: "failure", url, summary });
    }
    const retryAt = Date.now() + RETRY_DELAY_MS;
    if (!await this.#serialize(() => this.journal.update(watched, { url, retryAt, queued: true }))) return;
    await this.#report(watched, {
      state: "in_progress", url, summary: `${summary} Factory will retry in two minutes.`,
    });
  }

  async #report(watched: Stored, fields: Pick<BuildReport, "state" | "url" | "summary">) {
    const receipt = await this.journal.read(watched.worker);
    if (receipt?.state === "deleting" || (watched.owner && !receipt)) return;
    const current = publication(receipt);
    const superseded = current && current.commit !== watched.commit;
    if (superseded && current.ref === watched.ref) return;
    const report: BuildReport = {
      ...(superseded && { superseded: true }),
      repo: watched.repo,
      ref: watched.ref,
      commit: watched.commit,
      container: watched.container,
      ...fields,
      expires: Date.now() + REPORT_TTL_MS,
    };
    const signature = await signBuildReport(this.rootKey, report);
    const response = await fetch(`${this.settings.router}/builds`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ report, signature }),
    });
    if (!response.ok) {
      throw new Error(`The router refused the build report with status ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
  }
}
