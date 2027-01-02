import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { workflow } from "@notation/durable";
import { JobRecord, RepoQueue } from "@notation/factory/jobs";
import { hubCall, lock } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import shipIssue from "./workflow.ts";
import { memoryHub, REPO, until } from "./memory-hub.ts";
import stuck from "./repos/stuck.ts";
import { approve, type Report } from "./world.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

const hubFor = (t: TestContext, others?: Record<string, any>) => {
  let clock = 1_800_000_000_000;
  const hub = memoryHub(shipIssue, { now: () => clock, others });
  t.after(() => hub.stop());
  const queue = async () => (await hub.stores.store(RepoQueue, REPO).get()).state;
  return {
    ...hub, queue, now: () => clock,
    wait: (ms: number) => { clock += ms; },
    ended: async (issue: number) => !(`job-${issue}` in (await queue()).jobs),
    waits: async (issue: number) => (await hub.stores.store(JobRecord, `job-${issue}`).get()).state.waits.open,
  };
};

test("a job whose workflow never ends loses its lock after 24 hours, and the next job merges", async (t) => {
  const hub = hubFor(t, { "job-1": stuck });
  await hub.start(1);
  await until(async () => (await hub.queue()).locks.merge?.[0].granted);
  await hub.start(2);
  await until(async () => (await hub.queue()).locks.merge?.length === 2);
  hub.wait(23 * HOUR);
  await settle();
  assert.equal(await hub.ended(1), false);
  hub.wait(HOUR);
  assert.equal(await hub.outcome(1), "Job **feature** stopped. It reached its time limit of 24 hours.");
  assert.match(await hub.outcome(2), /It merged/);
});

test("a pause, a wait for the account and a wait in line don't count towards the limit", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const resetsAt = hub.now() + 100 * HOUR;
  let limited = false;
  world.work = (run): Report => {
    if (run.edit && run.issue.number <= 4 && !limited) {
      limited = true;
      return { usageLimit: { resetsAt }, sessionId: "session-1" };
    }
    return approve(run);
  };
  for (const issue of [1, 2, 3, 4]) await hub.start(issue);
  // The others now wait for the account, with every place to build. Job 5 waits in line.
  await until(async () => limited && (await Promise.all([1, 2, 3, 4].map(hub.waits))).every(Boolean));
  await hub.start(5);
  await until(() => hub.waits(5));
  await hub.pause(true, 1);
  hub.wait(101 * HOUR);
  for (const issue of [2, 3, 4, 5]) assert.match(await hub.outcome(issue), /It merged/);
  hub.wait(100 * HOUR);
  await settle();
  assert.equal(await hub.ended(1), false);
  await hub.pause(false, 1);
  assert.match(await hub.outcome(1), /It merged/);
});

test("a job can have a longer limit than the default", async (t) => {
  const hub = hubFor(t, { "job-1": stuck });
  await hub.start(1, "feature", 100 * HOUR);
  await until(async () => (await hub.queue()).locks.merge?.[0].granted);
  hub.wait(99 * HOUR);
  await settle();
  assert.equal(await hub.ended(1), false);
  hub.wait(HOUR);
  assert.equal(await hub.outcome(1), "Job **feature** stopped. It reached its time limit of 100 hours.");
});

test("the next run goes on with the work of one that was stopped at a time limit, and it counts as a retry", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  let stops = 2;
  world.work = async (run) => {
    if (!run.edit || !stops) return approve(run);
    const sessionId = `session-${stops--}`;
    await world.signal(run.id, { kind: "lost", reason: "It had no output.", saved: { sessionId } });
  };
  await hub.start(1);
  assert.match(await hub.outcome(1), /It merged/);
  const [first, second, third] = world.runs.filter(({ edit }) => edit);
  assert.equal(first.resume, undefined);
  assert.deepEqual(second.resume, { run: first.id, origin: first.id, sessionId: "session-2" });
  assert.deepEqual(third.resume, { run: second.id, origin: first.id, sessionId: "session-1" });

  stops = Infinity;
  await hub.start(2);
  assert.match(await hub.outcome(2), /exhausted its retries. It had no output\./);
});

test("the time before and after a pause counts", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  world.ci = () => "pending";
  const polls = () => world.actions.filter(({ kind }) => kind === "checks").length;
  await hub.start(1);
  await until(() => polls() && !world.active.size);
  await settle();
  hub.wait(HOUR);
  await until(() => polls() === 2);
  await settle();
  await hub.pause(true);
  hub.wait(MINUTE);
  await until(() => hub.waits(1));
  hub.wait(50 * HOUR);
  await hub.pause(false);
  await until(async () => !await hub.waits(1));
  await settle();
  const { at, waits } = (await hub.stores.store(JobRecord, "job-1").get()).state;
  assert.equal(hub.now() - at - waits.total, HOUR + MINUTE);
  hub.wait(23 * HOUR);
  assert.match(await hub.outcome(1), /It reached its time limit/);
});

test("two jobs that wait for each other's lock reach their limit", async (t) => {
  const both = (first: string, second: string) => workflow<any, any>(async function* (step) {
    yield* lock(step, first, { name: first }, async function* () {
      yield* step.delay("wait", MINUTE);
      yield* lock(step, second, { name: second }, async function* () {});
    });
    return "It had both.";
  });
  const hub = hubFor(t, { "job-1": both("a", "b"), "job-2": both("b", "a") });
  await hub.start(1);
  await until(async () => (await hub.queue()).locks.a);
  hub.wait(1000);
  await hub.start(2);
  await until(async () => (await hub.queue()).locks.b);
  await settle();
  hub.wait(MINUTE);
  await until(async () => {
    const { locks } = await hub.queue();
    return locks.a?.length === 2 && locks.b?.length === 2;
  });
  await settle();
  hub.wait(24 * HOUR - MINUTE - 1000);
  assert.match(await hub.outcome(1), /time limit/);
  assert.match(await hub.outcome(2), /It had both/);
});

test("a stop ends the job at once, and its agent is refused at its next signal", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  world.work = async (run) => {
    if (run.edit && run.issue.number === 1) await released;
    return approve(run);
  };
  await hub.start(1);
  await hub.start(2);
  await until(() => world.active.has("build 1"));
  const { id } = world.runs.find(({ edit, issue }) => edit && issue.number === 1)!;
  assert.equal(await world.signal(id, { kind: "heartbeat" }), true);
  assert.deepEqual(await hub.stopJobs(1, "@alice"), ["job-1"]);
  assert.equal(await hub.outcome(1), "Job **feature** stopped. @alice stopped it.");
  assert.equal(await world.signal(id, { kind: "heartbeat" }), false);
  release();
  assert.match(await hub.outcome(2), /It merged/);
  await settle();
  assert.equal(world.runs.filter(({ issue }) => issue.number === 1).length, 1, "nothing new started");
  assert.ok(!world.actions.some((action) => action.kind === "publish" && action.issue.number === 1));
  assert.deepEqual(await hub.stopJobs(1, "@alice"), [], "it has already ended");
});

test("a stop ends a paused job", async (t) => {
  const hub = hubFor(t);
  await hub.pause(true, 1);
  await hub.start(1);
  await until(() => hub.waits(1));
  await hub.stopJobs(1, "@alice");
  assert.match(await hub.outcome(1), /@alice stopped it/);
  assert.equal(hub.world.runs.length, 0);
});

/** A repo's workflow that takes a lock and never ends. */
const holding = (name: string) => workflow<any, any>(async function* (step) {
  yield* lock(step, "hold", { name }, async function* () {
    for (let n = 0; ; n++) yield* step.delay(`wait:${n}`, 1000);
  });
});

test("the time of a job counts once it has any lock, also if it asked for several at the same time", async (t) => {
  const greedy = workflow<any, string>(async function* (step) {
    yield* step.all("locks", ["a", "b"].map((name) => step.call(name, hubCall("factory.lock", { name, limit: 1 }))));
    return "It has both.";
  });
  const hub = hubFor(t, { "job-1": holding("a"), "job-2": holding("b"), "job-3": greedy });
  for (const issue of [1, 2]) await hub.start(issue);
  await until(async () => (await hub.queue()).locks.a && (await hub.queue()).locks.b);
  await hub.start(3);
  await until(async () => await hub.waits(3) === 2);
  await hub.stopJobs(1, "@alice");
  await until(async () => await hub.waits(3) === 0);
  await hub.stopJobs(2, "@alice");
  assert.match(await hub.outcome(3), /It has both/);
});

test("a workflow that gives up a lock before it has it can't stop its clock", async (t) => {
  const hub = hubFor(t, { "job-1": holding("merge"), "job-2": holding("merge") });
  await hub.start(1);
  await until(async () => (await hub.queue()).locks.merge);
  await hub.start(2);
  await until(() => hub.waits(2));
  // This is what `factory.unlock` does.
  await hub.stores.store(RepoQueue, REPO).update((draft) => { draft.locks.merge = draft.locks.merge.filter(({ job }) => job === "job-1"); });
  assert.match(await hub.outcome(2), /gave up the lock merge/);
  assert.equal(await hub.waits(2), 0);
});

test("a job that asks for more than 500 steps stops", async (t) => {
  const endless = workflow<any, any>(async function* (step) {
    for (let n = 0; ; n++) yield* step.call(`base:${n}`, github.base());
  });
  const hub = hubFor(t, { "job-1": endless });
  // The count starts high, so that the test is quick.
  await hub.start(1);
  await until(async () => (await hub.stores.store(JobRecord, "job-1").get()).state.steps > 1);
  await hub.stores.store(JobRecord, "job-1").update((draft) => { draft.steps += 490; });
  assert.match(await hub.outcome(1), /more than 500 steps/);
});

test("a stop ends only the jobs with the name that it's for", async (t) => {
  const hub = hubFor(t, { "job-1": stuck });
  await hub.start(1, "feature");
  await until(async () => (await hub.queue()).locks.merge);
  assert.deepEqual(await hub.stopJobs(1, "@alice", "docs"), []);
  assert.deepEqual(await hub.stopJobs(1, "@alice", "feature"), ["job-1"]);
});
