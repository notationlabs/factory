import { RetryableError } from "@notation/durable";
import * as v from "valibot";
import { refusal } from "./approvals.ts";
import { type Ports, Refusal } from "./ports.ts";
import { act, find, gate, type HubStep, hubStep, save } from "./step.ts";
import type { Made } from "./stores.ts";

/** How long to wait after each poll. Quick checks often end in the first minutes. */
const pollDelay = (poll: number) => poll < 30 ? 10_000 : 30_000;
/** Two hours of polls. The pauses of the job don't count, because no poll runs during a pause. */
const MAX_POLLS = 260;

/** Saves a new version of a pull request. */
async function* savePull(ports: Ports, hub: HubStep, pull: Extract<Made, { kind: "pull" }>) {
  yield* save(hub, pull);
  // The job can have stopped during the call to GitHub, and then nothing else closes the pull request.
  const stopped = yield* hub.record.select("stopped", ({ end }) => end !== undefined && "error" in end);
  if (stopped) yield* closePulls(ports, hub);
}

/** Closes the pull requests of a job that stopped. Resolves to the ones that it closed. A job never fails because of it. */
export async function* closePulls(ports: Ports, step: HubStep): AsyncGenerator<any, number[]> {
  // This also cleans up after a job that the outpost no longer has.
  const hub = { ...step, settings: undefined };
  // A later version of a pull request replaces the earlier one.
  const open = yield* hub.record.select("pulls", ({ made, merged }) => Object.values(Object.fromEntries(
    Object.values(made).filter((each): each is Extract<Made, { kind: "pull" }> => each.kind === "pull").map((each) => [each.candidate.pull, each]),
  )).filter(({ candidate }) => candidate.head !== merged).map(({ branch, candidate }) => ({ branch, candidate })));
  const closed: number[] = [];
  for (const { branch, candidate } of open) {
    try {
      const { kind } = yield* act(ports, hub, `close:${candidate.pull}`, () => ({ kind: "close", branch, candidate }), "closed", "notified");
      if (kind === "closed") closed.push(candidate.pull);
    } catch {
      // The pull request stays open, and a person can close it.
    }
  }
  return closed;
}

/** The part of the GitHub package that runs in the hub. Each entry is a workflow that a repo's workflow can start. */
export const githubWorkflows = (ports: Ports) => ({
  "github.base": hubStep(ports, v.object({}), async function* (hub) {
    const { base } = yield* act(ports, hub, "read", () => ({ kind: "base" }), "base");
    yield* save(hub, { kind: "base", base });
    return { id: hub.id, ...base };
  }),

  "github.publish": hubStep(ports, v.object({ change: v.string(), title: v.optional(v.string()), body: v.optional(v.string()) }), async function* (hub, params) {
    const { change, title, body } = params;
    yield* hub.record.update("take", ({ made }) => {
      const found = find(made, change, "change");
      if ((found.publishedBy ??= hub.id) !== hub.id) throw new Error("The change is already published.");
    });
    const { base, previous, run, summary, date } = yield* hub.record.select("change", ({ made }) => find(made, change, "change"));
    const branch = previous?.branch ?? `factory/job-${hub.issue.number}-${hub.id}`;
    const { candidate } = yield* act(ports, hub, "publish", async () => ({
      kind: "publish", base, branch, issue: hub.issue, summary, files: await ports.files.load(run), date,
      ...(previous && { previous: previous.candidate }), ...(title && { title }), ...(body && { body }),
    }), "published");
    yield* savePull(ports, hub, { kind: "pull", base, branch, candidate });
    return { id: hub.id, number: candidate.pull, head: candidate.head, base: candidate.base };
  }),

  "github.checks": hubStep(ports, v.object({ pull: v.string(), names: v.pipe(v.array(v.string()), v.minLength(1)) }), async function* (hub, params) {
    const { names } = params;
    const { candidate: { head, pull } } = yield* hub.record.select("pull", ({ made }) => find(made, params.pull, "pull"));
    for (let poll = 0; ; poll++) {
      const { pending, failed, conflict = false } = yield* act(ports, hub, `read:${poll}`, () => ({ kind: "checks", head, names, pull }), "checks");
      if (!pending.length || conflict) {
        const passed = names.filter((name) => !pending.includes(name) && !failed.includes(name));
        yield* save(hub, { kind: "checks", commit: head, positive: passed.length === names.length });
        return { id: hub.id, commit: head, passed, failed, conflict };
      }
      if (poll === MAX_POLLS) throw new Error(`Timed out waiting for ${pending.join(", ")} on ${head}.`);
      yield* hub.step.delay(`wait:${poll}`, pollDelay(poll));
      yield* gate(ports, hub, `gate:${poll}`);
    }
  }),

  "github.update": hubStep(ports, v.object({ pull: v.string(), base: v.string() }), async function* (hub, params) {
    const { version, base } = yield* hub.record.select("versions", ({ made }) => ({
      version: find(made, params.pull, "pull"), base: find(made, params.base, "base").base,
    }));
    const { branch, candidate } = version;
    if (base.branch !== version.base.branch) throw new Error("The default branch changed.");
    const result = yield* act(ports, hub, "merge", () => ({ kind: "update", base, branch, candidate }), "published", "conflict");
    if (result.kind === "conflict") return { status: "conflict" as const };
    yield* savePull(ports, hub, { kind: "pull", base, branch, candidate: result.candidate, mergedInto: params.pull });
    const { head, pull } = result.candidate;
    return { status: "merged" as const, pull: { id: hub.id, number: pull, head, base: base.sha } };
  }),

  "github.merge": hubStep(ports, v.object({ pull: v.string(), approvals: v.array(v.string()) }), async function* (hub, params) {
    const { version: { base, branch, candidate }, refused } = yield* hub.record.select("approvals", ({ made }) => ({
      version: find(made, params.pull, "pull"), refused: refusal(made, params.pull, params.approvals),
    }));
    if (refused) throw new Error(refused);
    const { kind } = yield* act(ports, hub, "merge", () => ({ kind: "merge", base, branch, candidate }), "merged", "base");
    if (kind === "merged") yield* hub.record.update("merged", (draft) => { draft.merged = candidate.head; });
    return kind === "merged";
  }),

  "github.createIssue": hubStep(ports, v.object({
    repo: v.string(), title: v.pipe(v.string(), v.trim(), v.minLength(1)), body: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(60_000)), pull: v.optional(v.string()),
  }), async function* (hub, { repo, title, body, pull: on }) {
    const { settings, pull } = yield* hub.record.select("pull", ({ settings, made }) => ({
      settings, pull: on === undefined ? undefined : find(made, on, "pull").candidate.pull,
    }));
    const { to, since } = yield* hub.step.run("repo", async () => {
      try {
        return { to: await ports.issueRepo(hub.repo, settings, repo), since: ports.now() };
      } catch (error) {
        if (error instanceof Refusal) throw error;
        throw new RetryableError(String(error), { maxAttempts: 8, retryInterval: 15_000 });
      }
    });
    const { issue } = yield* act(ports, hub, "create", () => ({
      kind: "issue", to, marker: hub.id, title, text: body, issue: hub.issue.number, ...(pull && { pull }), since,
    }), "created");
    return issue;
  }),

  "github.comment": hubStep(ports, v.object({ text: v.pipe(v.string(), v.maxLength(60_000)), on: v.optional(v.string()) }), async function* (hub, { text, on }) {
    const pull = on === undefined ? undefined : yield* hub.record.select("pull", ({ made }) => find(made, on, "pull").candidate.pull);
    yield* act(ports, hub, "post", () => ({
      kind: "notice", marker: hub.id, text, ...(pull ? { issue: pull, pullRequest: true } : { issue: hub.issue.number }),
    }), "notified");
    return null;
  }),
});
