import { RetryableError, workflow } from "@notation/durable";
import * as v from "valibot";
import { deliver } from "./instance.ts";
import { type Ports, Refusal, type RunRequest } from "./ports.ts";
import { closePulls } from "./github.ts";
import { act, find, gate, hubStep, type HubStep, save, uncounted } from "./step.ts";
import { grant, isPaused, JobRecord, type JobState, queueOf, type Report, Run, timeLeft } from "./stores.ts";

/** A runner that the hub hasn't heard from for this long counts as lost. */
export const LOST_AFTER_MS = 5 * 60_000;
const MAX_RETRIES = 3;
/** How long a job may work, unless its outpost says something else. */
const LIMIT_MS = 24 * 60 * 60_000;

const worker = {
  name: v.string(),
  /** The ID of a `base` or a `pull` of this job. */
  at: v.string(),
  secrets: v.optional(v.array(v.string()), []),
  container: v.optional(v.string()),
};
const agentParams = { ...worker, agent: v.string(), context: v.optional(v.record(v.string(), v.any())), notes: v.optional(v.string()) };

type Work = Pick<RunRequest, "name" | "secrets" | "container" | "command" | "env" | "agent" | "edit" | "verdicts" | "context" | "notes" | "base" | "candidate">;

/** Finds the commit that a step works on. */
const target = (made: JobState["made"], at: string) => {
  const found = find(made, at, "base", "pull");
  return found.kind === "pull" ? { base: found.base, candidate: found.candidate, branch: found.branch } : { base: found.base };
};

/** The ID of an attempt. Its container saves files under it, so it has no `/`. */
export const runId = (step: string, attempt: number) => `${step.replaceAll("/", "_")}_${attempt}`;

/**
 * Runs an agent or a command in a container, and resolves to its report. A run that is lost starts again up to three
 * times. If it was lost because its agent was stopped at a time limit, the next run goes on with its work. A run that the
 * hub refused, or whose account ran out, can start again any number of times.
 */
async function* attempt(ports: Ports, hub: HubStep, work: Work) {
  const { step, job, repo, issue, record } = hub;
  const { known, missing, settings, title } = yield* record.select("config", ({ name, agents, secrets, settings }) => ({
    settings, title: name,
    known: work.agent !== undefined && Object.hasOwn(agents, work.agent) ? agents[work.agent] : undefined, missing: work.secrets.filter((name) => !secrets.includes(name)),
  }));
  if (missing.length) throw new Error(`Add ${missing.join(", ")} to the secrets of the job, so that ${work.name} can use them.`);
  if (work.agent !== undefined && !known) throw new Error(`The outpost has no agent ${work.agent}.`);
  const runtime = known?.runtime;
  let resume: RunRequest["resume"];
  let retries = 0;
  for (let n = 0; ; n++) {
    if (n) yield* gate(hub, `gate:${n}`);
    if (runtime) {
      const { until, wait } = yield* step.run(`usage:${n}`, async () => {
        const until = await ports.usage.until(runtime);
        return { until, wait: Math.max(0, until - ports.now()) };
      });
      if (wait) {
        try {
          yield* act(ports, hub, `announce:${n}`, () => ({
            kind: "notice", issue: issue.number, marker: `${job}:usage:${runtime}`, update: true,
            text: `Job **${title}** is waiting because the \`${runtime}\` account reached its usage limit. Factory will try again at ${new Date(until).toISOString()}.`,
          }), "notified");
        } catch {
          // A locked issue can't get comments. The job waits all the same.
        }
        yield* uncounted(ports, hub, `rest:${n}`, () => step.delay(`rest:${n}`, wait));
        // The account can have run out again, and a person can have paused the job.
        continue;
      }
    }
    const id = runId(hub.id, n);
    const run = step.store(Run, { id });
    let seen = yield* step.run(`now:${n}`, () => ports.now());
    yield* run.update(`open:${n}`, (draft) => { Object.assign(draft, { job, repo, runtime, at: seen }); });
    // An image can still be building, so the five minutes start when the runner has the run.
    seen = yield* step.run(`dispatch:${n}`, async () => {
      try {
        await ports.dispatch({ id, repo, issue, runtime, ...work, ...(resume && { resume }), ...(settings !== undefined && { settings }) });
      } catch (error) {
        if (error instanceof Refusal) throw error;
        throw new RetryableError((error as Error).message, { maxAttempts: 90, retryInterval: 30_000 });
      }
      return ports.now();
    });
    let end: { kind: "refused" } | { kind: "lost"; reason?: string; saved?: { sessionId?: string } } | { kind: "finished"; report: Report };
    for (let beat = 0; ; beat++) {
      const waited = yield* run.when(`end:${n}:${beat}`, (state) => state.end, { deadline: seen + LOST_AFTER_MS });
      if (waited.status === "matched") {
        end = waited.value;
        break;
      }
      const last = yield* run.select(`seen:${n}:${beat}`, ({ at }) => at);
      if (last > seen) {
        seen = last;
        continue;
      }
      // The runner can still report before this write. After it, the hub refuses the runner.
      const { state } = yield* run.update(`lose:${n}`, (draft) => { draft.end ??= { kind: "lost" }; });
      end = state.end!;
      break;
    }
    if (end.kind === "refused") continue;
    if (end.kind === "lost") {
      if (++retries > MAX_RETRIES) throw new Error(`${work.name} exhausted its retries. ${end.reason ?? "The runner stopped responding."}`);
      if (end.saved) resume = { run: id, origin: resume?.origin ?? id, sessionId: end.saved.sessionId };
      continue;
    }
    if (!end.report.usageLimit) return { run: id, report: end.report };
    resume = { run: id, origin: resume?.origin ?? id, sessionId: end.report.sessionId };
  }
}

/** The notes of a report, if the step asked for them. */
const notesOf = (asked: string | undefined, { notes }: Report) => asked && notes !== undefined ? { notes } : {};

const checkReport = ({ name, base, candidate }: Work, report: Report) => {
  const commit = candidate?.head ?? base.sha;
  if (report.commit !== commit) throw new Error(`${name} returned an invalid result for ${commit}.`);
  if (report.verdict === "blocked") throw new Error(`${name} was blocked. ${report.summary}`);
  return commit;
};

/** The parts of the core package that run in the hub and that a repo's workflow can start. */
export const factoryWorkflows = (ports: Ports) => ({
  "factory.edit": hubStep(ports, v.object({ ...agentParams, base: v.optional(v.string()) }), async function* (hub, params) {
    const { name, secrets, container, agent, context, notes } = params;
    const { base, candidate, branch, known } = yield* hub.record.select("at", ({ made }) => {
      const at = target(made, params.at);
      return { ...at, known: at.base.branch, base: params.base === undefined ? at.base : find(made, params.base, "base").base };
    });
    if (base.branch !== known) throw new Error("The default branch changed.");
    const work = { name, secrets, container, agent, context, notes, base, candidate, edit: true };
    const { run, report } = yield* attempt(ports, hub, work);
    checkReport(work, report);
    const { verdict, summary = "", files } = report;
    if (verdict !== "approved" || !files?.length) throw new Error(`${name} supplied no changes. ${summary}`);
    const date = yield* hub.step.run("date", () => new Date(ports.now()).toISOString());
    yield* save(hub, { kind: "change", base, summary, date, run, ...(candidate && branch && { previous: { candidate, branch } }) });
    return { id: hub.id, summary, files, ...notesOf(notes, report) };
  }),

  "factory.review": hubStep(ports, v.object({ ...agentParams, verdicts: v.array(v.string()) }), async function* (hub, params) {
    const { name, secrets, container, agent, context, notes, verdicts } = params;
    const { base, candidate } = yield* hub.record.select("at", ({ made }) => target(made, params.at));
    const work = { name, secrets, container, agent, context, notes, verdicts, base, candidate };
    const { report } = yield* attempt(ports, hub, work);
    const commit = checkReport(work, report);
    const { verdict, summary = "" } = report;
    if (verdict === undefined || !verdicts.includes(verdict)) throw new Error(`${name} returned an invalid verdict.`);
    yield* save(hub, { kind: "review", commit, positive: verdict === "approved" });
    return { id: hub.id, commit, verdict, summary, ...notesOf(notes, report) };
  }),

  "factory.run": hubStep(ports, v.object({ ...worker, command: v.string(), env: v.optional(v.record(v.string(), v.string())) }), async function* (hub, params) {
    const { name, secrets, container, command, env } = params;
    const { base, candidate } = yield* hub.record.select("at", ({ made }) => target(made, params.at));
    const work = { name, secrets, container, command, env, base, candidate };
    const { report } = yield* attempt(ports, hub, work);
    const commit = checkReport(work, report);
    if (!report.command) throw new Error(`${name} returned an invalid result for ${commit}.`);
    yield* save(hub, { kind: "command", commit, positive: report.command.code === 0 });
    return { id: hub.id, commit, ...report.command };
  }),

  "factory.lock": hubStep(ports, v.object({ name: v.string(), limit: v.pipe(v.number(), v.integer(), v.minValue(1)) }), async function* (hub, { name, limit }) {
    const { step, repo, job, id } = hub;
    const queue = queueOf(step, repo);
    yield* queue.update("ask", (draft) => {
      if (!(job in draft.jobs)) return;
      const entries = Object.hasOwn(draft.locks, name) ? draft.locks[name] : (draft.locks[name] = []);
      if (entries.some((entry) => entry.job === job)) throw new Error(`The job already has or waits for the lock ${name}.`);
      entries.push({ id, job, limit, granted: false });
      grant(draft);
    });
    const turn = (key: string, untilOther: boolean) => queue.when(key, ({ jobs, locks }) => {
      if (!(job in jobs)) return "ended";
      const entry = Object.hasOwn(locks, name) ? locks[name].find((entry) => entry.id === id) : undefined;
      if (!entry) return "released";
      if (entry.granted) return "granted";
      return untilOther && Object.values(locks).flat().some((entry) => entry.job === job && entry.granted) && "other";
    });
    // Two jobs that each wait for the other's lock would wait forever. So the time counts once the job has any lock.
    let state = yield* uncounted(ports, hub, "line", () => turn("free", true));
    if (state === "other") state = yield* turn("turn", false);
    if (state === "ended") throw new Error("The job has ended.");
    if (state === "released") throw new Error(`The workflow gave up the lock ${name} before it had it.`);
    return { id };
  }),

  "factory.unlock": hubStep(ports, v.object({ lock: v.string() }), async function* ({ step, repo, job }, { lock }) {
    yield* queueOf(step, repo).update("release", (draft) => {
      for (const [name, entries] of Object.entries(draft.locks)) draft.locks[name] = entries.filter((entry) => entry.id !== lock || entry.job !== job);
      grant(draft);
    });
    return null;
  }),
});

export type JobParams = Pick<JobState, "name" | "repo" | "issue" | "agents" | "secrets" | "settings"> & {
  limitMs?: number;
};

/** Stops the job's clock during each of its pauses, whatever its steps are doing. Returns when the job has left the queue. */
async function* stopClockInPauses(ports: Ports, { step, repo, job, record }: Pick<HubStep, "step" | "repo" | "job" | "record">) {
  const queue = queueOf(step, repo);
  for (let n = 0; ; n++) {
    const state = yield* queue.when(`watch:${n}`, (state) => !(job in state.jobs) ? "ended" : isPaused(state, job) && "paused");
    if (state === "ended") return;
    yield* uncounted(ports, { record }, `paused:${n}`, () => queue.when(`resumed:${n}`, (state) => !(job in state.jobs) || !isPaused(state, job)));
  }
}

/** Waits until the job ends, and ends it when its time is up. */
async function* endOf(ports: Ports, { record }: Pick<HubStep, "record">) {
  for (let n = 0; ; n++) {
    // The limit can't end a job during a wait that doesn't count.
    yield* record.when(`counts:${n}`, ({ end, waits }) => end !== undefined || !waits.open);
    const { now, left, limitMs } = yield* record.select(`left:${n}`, (state) => {
      const now = ports.now();
      return { now, left: timeLeft(state, now), limitMs: state.limitMs };
    });
    if (left <= 0) yield* record.update("limit", (draft) => { draft.end ??= { error: `It reached its time limit of ${limitMs % 3_600_000 ? `${limitMs / 60_000} minutes` : `${limitMs / 3_600_000} hours`}.` }; });
    const ended = yield* record.when(`end:${n}`, ({ end }) => end, { deadline: now + Math.max(left, 0) });
    if (ended.status === "matched") return ended.value;
  }
}

/**
 * Runs a repo's workflow in the job's own instance, and cleans up after it. A workflow that fails, that never ends, or
 * that ends without releasing a lock, can't hold up other jobs. Start it with the context `job` set to its execution ID.
 */
export const jobWorkflow = (ports: Ports) =>
  workflow<JobParams, string>(async function* (step, event) {
    const { name, repo, issue, agents, secrets, settings, limitMs = LIMIT_MS } = event.params;
    const job = event.executionId;
    const queue = queueOf(step, repo);
    const record = step.store(JobRecord, { id: job });
    yield* record.update("open", (draft) => { Object.assign(draft, { name, repo, issue, agents, secrets, limitMs, ...(settings !== undefined && { settings }), at: ports.now() }); });
    yield* queue.update("join", (draft) => { draft.jobs[job] = { issue: issue.number, name }; });
    yield* step.run("start", () => deliver(() => ports.jobs.start(repo, job, { repo, issue })));
    const [end] = yield* step.all("work", [
      (async function* () {
        const end = yield* endOf(ports, { record });
        // The steps that the workflow left behind see that the job ended, and do nothing more.
        yield* queue.update("leave", (draft) => {
          delete draft.jobs[job];
          grant(draft);
        });
        return end;
      })(),
      stopClockInPauses(ports, { step, repo, job, record }),
    ]);
    const outcome = "error" in end ? `Job **${name}** stopped. ${end.error}` : `Job **${name}** finished.${end.result === undefined ? "" : ` ${end.result}`}`;
    const hub: HubStep = { step, id: job, job, repo, issue, record };
    const closed = "error" in end ? yield* closePulls(ports, hub) : [];
    const text = [outcome, ...closed.map((pull) => `It closed #${pull}. Reopen it to go on with the change by hand.`)].join(" ");
    try {
      yield* act(ports, hub, "post", () => ({ kind: "notice", issue: issue.number, marker: job, text }), "notified");
    } catch {
      // An issue that can't get comments, such as a deleted one, must not prevent the clean-up.
    }
    yield* step.run("files", () => deliver(() => ports.files.remove(job)));
    yield* step.run("remove", () => deliver(() => ports.jobs.remove(repo, job)));
    return outcome;
  });
