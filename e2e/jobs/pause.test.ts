import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import shipIssue from "./workflow.ts";
import { workflow } from "@notation/durable";
import { JobRecord, RepoQueue } from "@notation/factory/jobs";
import { lock } from "@notation/factory/steps";
import { memoryHub, REPO, until } from "./memory-hub.ts";
import { approve, type Report } from "./world.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const hubFor = (t: TestContext) => {
  let clock = 1_800_000_000_000;
  const hub = memoryHub(shipIssue, { now: () => clock });
  t.after(() => hub.stop());
  return { ...hub, wait: (ms: number) => { clock += ms; }, now: () => clock };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** Has the matching runs wait until the returned function is called. */
const hold = (hub: ReturnType<typeof hubFor>, matches: (run: any) => boolean) => {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const { work } = hub.world;
  hub.world.work = async (run) => {
    if (matches(run)) await released;
    return work(run);
  };
  return release;
};

test("during a pause a running agent finishes, nothing new starts, and the job goes on after it", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const release = hold(hub, ({ edit }) => edit);
  await hub.start(1);
  await until(() => world.active.has("build 1"));
  await hub.pause(true, 1);
  release();
  await until(() => !world.active.size);
  await settle();
  assert.deepEqual(world.actions.map(({ kind }) => kind), ["base"], "the finished build isn't published");
  hub.wait(48 * HOUR);
  await settle();
  assert.equal(world.runs.length, 1);
  await hub.pause(false, 1);
  assert.match(await hub.outcome(1), /It merged/);
  assert.equal(world.runs.filter(({ edit }) => edit).length, 1, "the build's result was saved");
});

test("a run that still waits for its container when the job is paused doesn't start, and is sent again", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const signal = world.signal;
  let paused = false;
  world.signal = async (run, event) => {
    if (event.kind === "claim" && !paused) {
      paused = true;
      await hub.pause(true);
    }
    return signal(run, event);
  };
  await hub.start(1);
  await until(() => paused);
  await settle();
  assert.equal(world.runs.length, 1);
  assert.equal(world.moments.length, 0, "no agent started");
  await hub.pause(false);
  assert.match(await hub.outcome(1), /It merged/);
  assert.equal(world.runs.filter(({ edit }) => edit).length, 2);
});

test("a paused job keeps its lock, and one that waits for a lock lets the others go first", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const release = hold(hub, ({ edit, issue }) => edit && issue.number <= 4);
  for (const issue of [1, 2, 3, 4]) await hub.start(issue);
  await until(() => world.peak("build") === 4);
  await hub.start(5);
  await settle();
  await hub.start(6);
  await settle();
  await hub.pause(true, 1);
  await hub.pause(true, 5);
  release();
  for (const issue of [2, 3, 4, 6]) assert.match(await hub.outcome(issue), /It merged/);
  assert.ok(!world.runs.some(({ issue }) => issue.number === 5));
  const { locks } = (await hub.stores.store(RepoQueue, REPO).get()).state;
  assert.deepEqual(locks.build.map(({ job, granted }) => [job, granted]), [["job-1", true], ["job-5", false]]);
  for (const issue of [1, 5]) await hub.pause(false, issue);
  for (const issue of [1, 5]) assert.match(await hub.outcome(issue), /It merged/);
});

test("the two hours for GitHub's checks don't run during a pause", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  let ready = false;
  world.ci = () => ready ? "success" : "pending";
  await hub.start(1);
  await until(() => world.actions.some(({ kind }) => kind === "checks") && !world.active.size);
  await settle();
  await hub.pause(true);
  for (let i = 0; i < 5; i++) {
    hub.wait(HOUR);
    await settle();
  }
  await hub.pause(false);
  await settle();
  ready = true;
  hub.wait(MINUTE);
  assert.match(await hub.outcome(1), /It merged/);
});

test("the pauses of an issue and of its repo are independent", async (t) => {
  const hub = hubFor(t);
  await hub.pause(true);
  await hub.pause(true, 1);
  await hub.start(1);
  await hub.start(2);
  await settle();
  assert.equal(hub.world.actions.length, 0);
  await hub.pause(false);
  assert.match(await hub.outcome(2), /It merged/);
  assert.ok(!hub.world.runs.some(({ issue }) => issue.number === 1));
  await hub.pause(false, 1);
  assert.match(await hub.outcome(1), /It merged/);
});

test("when an account runs out, its agents wait for the reset, commands go on, and the agent resumes", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const resetsAt = hub.now() + 3 * HOUR;
  let limited = false;
  world.work = (run): Report => {
    if (run.verdicts && !limited) {
      limited = true;
      return { usageLimit: { resetsAt }, sessionId: "session-1" };
    }
    return approve(run);
  };
  await hub.start(1);
  await until(() => limited && !world.active.size);
  await hub.start(2);
  await settle();
  const count = world.runs.length;
  assert.ok(world.runs.some(({ command }) => command), "the live tests ran");
  assert.ok(!world.runs.some(({ issue }) => issue.number === 2), "another job's agent waits too");
  assert.match(world.comments.get("job-1:usage:claude")!.text, /reached its usage limit/);
  hub.wait(2 * HOUR);
  await settle();
  assert.equal(world.runs.length, count, "it doesn't try before the reset");
  // A pause during the wait has to end too.
  await hub.pause(true, 1);
  hub.wait(HOUR);
  assert.match(await hub.outcome(2), /It merged/);
  assert.equal(world.runs.filter(({ verdicts, issue }) => verdicts && issue.number === 1).length, 1);
  await hub.pause(false, 1);
  assert.match(await hub.outcome(1), /It merged/);
  const reviews = world.runs.filter(({ verdicts, issue }) => verdicts && issue.number === 1);
  assert.equal(reviews.length, 2);
  assert.deepEqual(reviews[1].resume, { run: reviews[0].id, origin: reviews[0].id, sessionId: "session-1" });
});

test("a runner that disappears is replaced three times, and its late report is refused", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  world.work = (run) => run.edit ? undefined : approve(run);
  await hub.start(1);
  for (let sent = 1; sent <= 4; sent++) {
    await until(() => world.runs.length === sent && !world.active.size);
    await settle();
    hub.wait(6 * MINUTE);
  }
  assert.match(await hub.outcome(1), /builder exhausted its retries/);
  assert.equal(world.runs.length, 4);
  assert.equal(await world.signal(world.runs[0].id, { kind: "finish", report: { commit: "base-0", verdict: "approved" } }), false);
});

test("a pause or resume by an event covers only jobs of its name, and can't undo a person's pause", async (t) => {
  const hub = hubFor(t);
  await hub.pause(true, 1, { job: "docs" });
  await hub.pause(true, 2);
  await hub.pause(false, 2, { job: "feature", delivery: "unlabeled", at: Date.now() });
  await hub.start(1, "feature");
  await hub.start(2, "feature");
  assert.match(await hub.outcome(1), /It merged/);
  assert.ok(!hub.world.runs.some(({ issue }) => issue.number === 2));
  await hub.pause(false, 2);
  assert.match(await hub.outcome(2), /It merged/);
});

test("an event that arrives late or twice doesn't change a pause", async (t) => {
  const hub = hubFor(t);
  const event = (paused: boolean, delivery: string, at?: number) => hub.pause(paused, 1, { job: "feature", delivery, ...(at && { at }) });
  assert.ok(await event(true, "a", 2000));
  assert.equal(await event(false, "b", 1000), undefined, "the resume is older than the pause");
  assert.equal(await event(false, "c", 2000), undefined, "at the same time, the pause wins");
  assert.ok(await event(false, "d", 3000));
  assert.equal(await event(true, "a", 2000), undefined, "it's the first event again");
  // Some platforms give no time.
  assert.ok(await event(true, "e"));
  assert.ok(await event(false, "f"));
  assert.equal(await event(true, "e"), undefined);
  await hub.start(1);
  assert.match(await hub.outcome(1), /It merged/);
});

test("a pause doesn't count towards the limit, whatever the job waits for", async (t) => {
  let clock = 1_800_000_000_000;
  const delay = workflow<any, string>(async function* (step) {
    yield* step.delay("own", 20 * HOUR);
    return "It waited.";
  });
  const second = workflow<any, string>(async function* (step) {
    return yield* lock(step, "first", { name: "a" }, () => lock(step, "second", { name: "b" }, async function* () { return "It has both."; }));
  });
  const holder = workflow<any, any>(async function* (step) {
    yield* lock(step, "hold", { name: "b" }, () => step.delay("wait", 1000 * HOUR));
  });
  const hub = memoryHub(shipIssue, { now: () => clock, others: { "job-1": delay, "job-2": second, "job-3": holder } });
  t.after(() => hub.stop());
  const queue = async () => (await hub.stores.store(RepoQueue, REPO).get()).state;
  const clockStopped = async (issue: number) => (await hub.stores.store(JobRecord, `job-${issue}`).get()).state.waits.open > 0;
  await hub.start(3);
  await until(async () => (await queue()).locks.b);
  for (const issue of [1, 2]) await hub.start(issue);
  await until(async () => (await queue()).locks.b.length === 2 && "job-1" in (await queue()).jobs);
  for (const issue of [1, 2]) await hub.pause(true, issue);
  await until(async () => (await Promise.all([1, 2].map(clockStopped))).every(Boolean));
  clock += 25 * HOUR;
  await settle();
  for (const issue of [1, 2]) await hub.pause(false, issue);
  await hub.stopJobs(3, "@alice");
  assert.match(await hub.outcome(1), /It waited/);
  assert.match(await hub.outcome(2), /It has both/);
});
