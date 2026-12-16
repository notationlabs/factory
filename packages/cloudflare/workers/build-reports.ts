import { type BuildReport, signBuildReport } from "@notation/factory/router";
import { buildsFor, matchesBuild } from "../lib/deployment/builds.ts";
import { inspect, newBindings } from "../lib/deployment/ownership.ts";
import { BuildJournal, CLAIM_MS, POLL_MS, receiptPrefix, RETRY_DELAY_MS, type Stored, watchKey } from "./build-journal.ts";
import { canRetry, OwnershipError, publication } from "../lib/deployment/protocol.ts";
import type { OutpostSettings } from "./outpost-settings.ts";

const logError = (build: Stored, error: unknown) =>
  console.error(JSON.stringify({ worker: build.worker, commit: build.commit, error: String(error) }));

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
    for (const [key, build] of (await this.journal.storage.list()) as Map<string, Stored>) {
      if (key.startsWith(receiptPrefix)) continue;
      try {
        if (build.terminal) await this.#finish(build, build.terminal);
        else if (build.retryAt === undefined) await this.#poll(build);
        else if (build.retryAt <= Date.now() && (!due || build.retryAt < due.retryAt!)) due = build;
      } catch (error) {
        logError(build, error);
      }
    }
    // Deliver reports before waiting for the serialized deployer. Handle at most one retry per alarm.
    if (due) await this.#dispatch(due).catch((error) => logError(due, error));
    const keys = await this.journal.storage.list();
    if ([...keys.keys()].some((k) => !k.startsWith(receiptPrefix))) await this.journal.storage.setAlarm(Date.now() + POLL_MS);
  }

  async #dispatch(build: Stored) {
    if (!canRetry(await this.journal.read(build.worker), build)) {
      return this.#finish(build, { state: "cancelled", url: build.url, summary: "A newer source superseded this build." });
    }
    try {
      if (await this.retry(build)) return;
    } catch (error) {
      logError(build, error);
      const failures = (build.dispatchFailures ?? 0) + 1;
      if (failures < 3) {
        const retryAt = Date.now() + POLL_MS * failures;
        await this.#serialize(() => this.journal.save({ ...build, retryAt, dispatchFailures: failures }));
        return;
      }
    }
    await this.#finish(build, { state: "failure", url: build.url, summary: "Factory could not retry the failed build." });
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
    await this.#report(watched, terminal);
    await this.#serialize(() => this.journal.storage.delete(key));
  }

  async #poll(watched: Stored) {
    const { settings, token, journal } = this;
    const { worker, owner, build: uuid } = watched;
    if (owner && !uuid) {
      const receipt = await journal.read(worker);
      if (publication(receipt)?.commit !== watched.commit || receipt?.state === "deleting") {
        return this.#finish(watched, { state: "cancelled", summary: "The source changed." });
      }
      if (receipt?.state === "staging") return;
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
        await this.#serialize(() => journal.save({ ...watched, url }));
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
        if (!(error instanceof OwnershipError)) throw error;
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
    if (watched.queued || watched.retried || !watched.owner) return;
    await this.#report(watched, { state: "queued" });
    await this.#serialize(() => this.journal.save({ ...watched, queued: true }));
  }

  async #failure(watched: Stored, summary: string, url?: string) {
    if (!watched.owner || watched.retried || !await this.journal.current(watched)) {
      return this.#finish(watched, { state: "failure", url, summary });
    }
    const retryAt = Date.now() + RETRY_DELAY_MS;
    if (!await this.#serialize(() => this.journal.save({ ...watched, url, retryAt }))) return;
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
