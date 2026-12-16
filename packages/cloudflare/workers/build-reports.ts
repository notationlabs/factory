import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { buildsFor, matchesBuild } from "../lib/deployment/builds.ts";
import { inspect, newBindings } from "../lib/deployment/ownership.ts";
import { BuildJournal, POLL_MS, receiptPrefix, type Stored, watchKey } from "./build-journal.ts";
import type { OutpostSettings } from "./outpost-settings.ts";

// Once a publisher has permission, only its stopped status can release it.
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
  readonly retry: (build: Stored) => Promise<void>;

  constructor(
    journal: BuildJournal, settings: OutpostSettings, token: string, rootKey: string,
    serialize: ReturnType<typeof journalQueue>, retry: (build: Stored) => Promise<void>,
  ) {
    this.retry = retry;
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
        if (build.terminal) {
          await this.#finish(build, build.terminal);
          continue;
        }
        if (build.retryAt !== undefined) {
          if (Date.now() < build.retryAt) continue;
          await this.retry(build);
          await this.#serialize(() => this.journal.storage.delete(key));
          continue;
        }
        await this.#poll(build);
      } catch (error) {
        console.error(JSON.stringify({ worker: build.worker, commit: build.commit, error: String(error) }));
      }
    }
    const keys = (await this.journal.storage.list()) as Map<string, unknown>;
    if ([...keys.keys()].some((k) => !k.startsWith(receiptPrefix))) await this.journal.storage.setAlarm(Date.now() + POLL_MS);
  }

  // A router outage can outlast both the build and its timeout. Keep the result until the check is delivered.
  async #finish(watched: Stored, terminal: NonNullable<Stored["terminal"]>) {
    const key = watchKey(watched);
    const saved = await this.#serialize(async () => {
      if (!await this.journal.save({ ...watched, terminal })) return false;
      if (terminal.state !== "success") await this.journal.failed(watched);
      return true;
    });
    if (!saved) return;
    await this.#report(this.settings.router, watched, terminal);
    await this.#serialize(() => this.journal.storage.delete(key));
  }

  async #poll(watched: Stored) {
    const { settings, token, journal } = this;
    const { worker, owner, build: uuid } = watched;
    if (owner && !uuid) {
      if (!await journal.current(watched)) return this.#finish(watched, { state: "cancelled", summary: "The source changed." });
      if (Date.now() - watched.since > GIVE_UP_MS) return this.#failure(watched, "No build claimed this commit within 2 hours.");
      return;
    }
    const builds = await buildsFor(token, settings.accountId, watched.tag);
    const build = builds.find((b) => matchesBuild(b, watched));
    if (!build) return;
    const url = buildUrl(settings.accountId, worker, build.build_uuid);
    if (build.status !== "stopped") {
      if (!watched.url) {
        await this.#report(settings.router, watched, { state: "in_progress", url });
        await this.#serialize(() => journal.save({ ...watched, url }));
      }
      return;
    }
    if (owner && await journal.current(watched)) {
      const receipt = (await journal.read(worker))!;
      const live = await inspect(token, settings, watched.repo, { ...watched, ...receipt.pins });
      const pins = newBindings(worker, live, receipt);
      if (pins) await this.#serialize(async () => {
        if (await journal.current(watched)) await journal.handle({ op: "pin", worker, pins });
      });
    }
    const summary = `Workers Builds: ${build.build_outcome ?? "no outcome"}.`;
    if (build.build_outcome === "fail" || build.build_outcome === "terminated") {
      return this.#failure(watched, summary, url);
    }
    const state = build.build_outcome === "success" ? "success" : build.build_outcome === "cancelled" ? "cancelled" : "failure";
    await this.#finish(watched, { state, url, summary });
  }

  async #failure(watched: Stored, summary: string, url?: string) {
    if (!watched.owner || watched.retried || !await this.journal.current(watched)) {
      return this.#finish(watched, { state: "failure", url, summary });
    }
    const retryAt = Date.now() + RETRY_DELAY_MS;
    if (!await this.#serialize(() => this.journal.save({ ...watched, url, retryAt }))) return;
    await this.#report(this.settings.router, watched, {
      state: "in_progress", url, summary: `${summary} Factory will retry in two minutes.`,
    });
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
