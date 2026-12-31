import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { JobAction, Run } from "@notation/factory/router";
import type { Workflow } from "../../factory/contracts/job.ts";
import { agent, approve } from "../../factory/router/test/job-hub.ts";
import { QueueHub } from "./test/queue-hub.ts";

const builder = agent("builder");
const reviewer = agent("reviewer");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const ship: Workflow = async ({ edit, review, publish, merge }) => {
  const pull = await publish(await edit(builder));
  await merge(pull, [await review(reviewer, { at: pull })]);
};
const locked: Workflow = (job) => job.lock("jobs", async () => { await ship(job); });

const start = (t: TestContext, workflow: Workflow) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const queue = new QueueHub(workflow);
  const { hub } = queue;
  return {
    queue, hub,
    wait: (ms: number) => t.mock.timers.setTime(Date.now() + ms),
    kinds: () => hub.actions.map(({ kind }) => kind),
    last: () => hub.runs.at(-1)!,
    /** Has every run approve until the queue rests. */
    finishAll: async () => {
      for (let done = 0; ; ) {
        await queue.settle();
        if (done === hub.runs.length) return;
        for (; done < hub.runs.length; done++) await queue.finish(hub.runs[done]!);
      }
    },
  };
};

test("a running agent finishes during a pause, and nothing after it starts until the job is resumed", async (t) => {
  const { queue, hub, kinds, last, finishAll, wait } = start(t, ship);
  await queue.enqueue(1);
  await queue.settle();
  await queue.signal(last(), { kind: "claim" });
  assert.deepEqual(await queue.pause({ issue: 1 }), [{ issue: 1, name: "change", paused: true, running: ["builder"], locks: [] }]);
  await queue.report(last());
  await queue.settle();
  assert.deepEqual(kinds(), ["base"]);
  assert.equal(queue.job(1)!.steps.at(-1)!.kind, "edit");
  assert.ok(queue.job(1)!.steps.at(-1)!.outcome, "the agent's result is saved");
  assert.equal(queue.alarm, null, "a paused queue without runners sleeps");
  wait(48 * HOUR);
  await queue.resume({ issue: 1 });
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
  assert.deepEqual(kinds(), ["base", "publish", "merge", "notice"]);
  assert.deepEqual(hub.runs.map(({ job }) => job!.name), ["builder", "reviewer"]);
});

test("a pause stops a merge that hasn't begun, and a merge that is under way finishes", async (t) => {
  for (const early of [true, false]) await t.test(early ? "before" : "during", async (t) => {
    const { queue, hub, kinds, last, finishAll } = start(t, ship);
    await queue.enqueue(1);
    await queue.settle();
    await queue.finish(last());
    await queue.settle();
    await queue.finish(last());
    if (early) await queue.pause();
    else queue.onEffect = async (effect) => { if ("kind" in effect && effect.kind === "merge") await queue.pause(); };
    await queue.settle();
    assert.equal(hub.main.length, early ? 1 : 2);
    assert.equal(queue.outcome(1), undefined);
    await queue.resume();
    await finishAll();
    assert.match(queue.outcome(1)!, /finished/);
    assert.equal(kinds().filter((kind) => kind === "merge").length, 1);
  });
});

test("a merge that crashed before it was saved isn't tried again until the job is resumed, and doesn't merge twice", async (t) => {
  const { queue, hub, kinds, last, finishAll, wait } = start(t, ship);
  await queue.enqueue(1);
  await queue.settle();
  await queue.finish(last());
  await queue.settle();
  await queue.finish(last());
  while (!kinds().includes("merge")) {
    const saved = [...queue.storage];
    const { alarm } = queue;
    await queue.tick();
    if (!kinds().includes("merge")) continue;
    // The merge reached GitHub, and its result is lost.
    queue.storage.clear();
    for (const [key, value] of saved) queue.storage.set(key, value);
    queue.alarm = alarm;
  }
  await queue.pause();
  await queue.settle();
  wait(HOUR);
  await queue.settle();
  assert.equal(kinds().filter((kind) => kind === "merge").length, 1);
  await queue.resume();
  await finishAll();
  assert.equal(hub.main.length, 2);
  assert.match(queue.outcome(1)!, /finished/);
});

test("a pause that arrives while a run's tokens are minted stops its dispatch", async (t) => {
  const { queue, hub, finishAll } = start(t, ship);
  await queue.enqueue(1);
  queue.onToken = async () => { await queue.pause(); };
  await queue.settle();
  assert.equal(hub.runs.length, 0);
  queue.onToken = () => {};
  await queue.resume();
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
});

test("a pause that arrives after the alarm read the job stops the step that the alarm was about to do", async (t) => {
  for (const kind of ["publish", "merge"]) await t.test(kind, async (t) => {
    const { queue, kinds, finishAll } = start(t, ship);
    await queue.enqueue(1);
    queue.onOutpost = async () => {
      const step = queue.job(1)?.steps.at(-1);
      if (step?.kind === kind && step.outcome === undefined && !queue.storage.has("paused/repo/*")) await queue.pause();
    };
    await finishAll();
    assert.ok(queue.storage.has("paused/repo/*"));
    assert.ok(!(kinds() as string[]).includes(kind));
    queue.onOutpost = () => {};
    await queue.resume();
    await finishAll();
    assert.equal(kinds().filter((each) => each === kind).length, 1);
    assert.match(queue.outcome(1)!, /finished/);
  });
});

test("a runner that is lost during a pause is replaced after it", async (t) => {
  const { queue, hub, last, finishAll, wait } = start(t, ship);
  await queue.enqueue(1);
  await queue.settle();
  await queue.signal(last(), { kind: "claim" });
  await queue.pause();
  await queue.settle();
  wait(24 * HOUR);
  await queue.settle();
  assert.equal(hub.runs.length, 1);
  assert.equal(queue.alarm, null);
  await queue.resume();
  await finishAll();
  assert.deepEqual(hub.runs.map(({ job }) => job!.name), ["builder", "builder", "reviewer"]);
  assert.match(queue.outcome(1)!, /finished/);
});

test("paused time doesn't count towards the wait for checks or for an image", async (t) => {
  await t.test("checks", async (t) => {
    const { queue, hub, kinds, finishAll, wait } = start(t, async ({ edit, publish, checks }) => {
      return `It passed ${(await checks(await publish(await edit(builder)), ["ci"])).passed.join()}.`;
    });
    let pending = ["ci"];
    hub.answer = ({ kind }) => kind === "checks" ? { kind, pending, failed: [] } : undefined;
    await queue.enqueue(1);
    await finishAll();
    wait(HOUR);
    await queue.settle();
    await queue.pause();
    await queue.settle();
    const polls = kinds().length;
    wait(30 * HOUR);
    await queue.settle();
    assert.equal(kinds().length, polls);
    await queue.resume();
    await queue.settle();
    wait(50 * MINUTE);
    await queue.settle();
    assert.equal(queue.outcome(1), undefined);
    // A second pause adds to the first.
    await queue.pause();
    await queue.settle();
    wait(30 * HOUR);
    await queue.resume();
    await queue.settle();
    assert.equal(queue.outcome(1), undefined);
    wait(11 * MINUTE);
    await queue.settle();
    assert.match(queue.outcome(1)!, /Timed out waiting for ci/);
    pending = [];
  });
  await t.test("image", async (t) => {
    const { queue, hub, last, finishAll, wait } = start(t, ship);
    await queue.enqueue(1);
    await queue.settle();
    await queue.finish(last());
    hub.result = "building";
    await queue.settle();
    await queue.pause();
    await queue.settle();
    wait(30 * HOUR);
    await queue.resume();
    await queue.settle();
    assert.equal(queue.outcome(1), undefined);
    hub.result = "queued";
    wait(MINUTE);
    await finishAll();
    assert.match(queue.outcome(1)!, /finished/);
  });
});

test("an issue and its repo are paused independently, and a named pause is part of its level", async (t) => {
  const { queue, hub, finishAll } = start(t, ship);
  await queue.pause({ issue: 1 });
  await queue.pause();
  for (const issue of [1, 2]) await queue.enqueue(issue);
  await finishAll();
  assert.deepEqual((await queue.resume())!.map(({ issue, paused }) => [issue, paused]), [[1, true], [2, false]]);
  await finishAll();
  assert.equal(queue.outcome(1), undefined);
  assert.match(queue.outcome(2)!, /finished/);
  await queue.pause();
  assert.deepEqual((await queue.resume({ issue: 1 }))!.map(({ paused }) => paused), [true]);
  await queue.resume();

  // An event's resume doesn't undo the CLI's pause, and the CLI's resume undoes both.
  await queue.pause({ issue: 1 });
  await queue.pause({ issue: 1, job: "change" });
  assert.equal((await queue.resume({ issue: 1, job: "change" }))![0]!.paused, true);
  await queue.pause({ issue: 1, job: "change" });
  assert.equal((await queue.resume({ issue: 1 }))![0]!.paused, false);
  // Issue 1 isn't issue 10, and another job's name doesn't match.
  await queue.pause({ issue: 10 });
  await queue.pause({ job: "other" });
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
  assert.equal(hub.main.length, 3);
});

test("a redelivered pause doesn't pause the job again", async (t) => {
  const { queue } = start(t, ship);
  await queue.enqueue(1);
  assert.ok(await queue.pause({ issue: 1, job: "change", delivery: "d1" }));
  assert.ok(await queue.resume({ issue: 1, job: "change", delivery: "d2" }));
  assert.equal(await queue.pause({ issue: 1, job: "change", delivery: "d1" }), undefined);
  assert.equal((await queue.resume({ issue: 1 }))![0]!.paused, false);
});

test("a job that starts paused does no work before it's resumed", async (t) => {
  const { queue, hub, finishAll } = start(t, ship);
  await queue.pause({ issue: 1, job: "change" });
  await queue.enqueue(1);
  await finishAll();
  assert.deepEqual([hub.runs.length, hub.actions.length], [0, 0]);
  await queue.resume({ issue: 1, job: "change" });
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
});

test("a job without work takes the current config when it's resumed, and a job with work keeps its own", async (t) => {
  const { queue, hub, last, finishAll, wait } = start(t, async ({ edit, exec }) => { await edit(builder); await exec("test"); });
  hub.outpost.jobs!.change!.secrets = [];
  await queue.enqueue(1);
  await queue.settle();
  await queue.signal(last(), { kind: "claim" });
  const first = last();
  // The second job has only read the default branch. Its image is still building.
  hub.result = "building";
  await queue.enqueue(2);
  await queue.settle();
  assert.equal(queue.job(2)!.steps.length, 2);
  await queue.pause();
  await queue.settle();
  assert.equal(queue.job(2)!.steps.length, 0);
  const programs = () => [...queue.storage.keys()].filter((key) => key.startsWith("program/"));
  const [old] = programs();

  const outpost = structuredClone(hub.outpost);
  outpost.agents.builder = { runtime: "claude", model: "new" };
  outpost.containers.other = { ...outpost.containers.dev!, files: { "new.txt": "new" } };
  Object.assign(outpost.jobs!.change!, { container: "other", secrets: ["NEW"] });
  hub.outpost = outpost;
  hub.result = "queued";
  let failures = 2;
  queue.snapshot = async () => {
    if (failures-- > 0) throw new Error("offline");
    return { program: { main: "new", modules: {} }, outpost };
  };
  t.mock.method(console, "error", () => {});
  await queue.resume();
  await queue.settle();
  assert.equal(queue.job(2)!.steps.length, 0, "it waits for the deployer");
  // A pause and a resume while the hub can't read the config change nothing.
  await queue.pause();
  await queue.settle();
  await queue.resume();
  for (let i = 0; i < 4; i++) {
    wait(MINUTE);
    await queue.settle();
  }
  assert.equal(programs().length, 2);
  const run = last();
  assert.deepEqual([run.container, run.files, (run.agent as any).model, run.job!.issue.number], ["other", { "new.txt": "new" }, "new", 2]);
  assert.deepEqual([queue.job(1)!.containers, Object.keys(queue.job(2)!.containers!)], [undefined, ["dev", "other"]]);
  assert.deepEqual([queue.job(1)!.secrets, queue.job(2)!.secrets, queue.job(1)!.container.id], [[], ["NEW"], "dev"]);
  assert.ok(old && programs().includes(old), "the first job still uses the old program");
  await queue.report(first);
  await finishAll();
  assert.deepEqual([...queue.storage.keys()].filter((key) => /^(program|program-use|pending|watch)\//.test(key)), []);
});

test("a job whose config is gone stops when it's resumed, and not before", async (t) => {
  const { queue, hub, finishAll } = start(t, ship);
  await queue.enqueue(1);
  await queue.pause();
  delete hub.outpost.jobs!.change;
  await finishAll();
  assert.equal(queue.outcome(1), undefined);
  await queue.resume();
  await finishAll();
  assert.match(queue.outcome(1)!, /no longer configured/);
});

test("a paused job without work gives its lock and its turn away, and gets its place back", async (t) => {
  const { queue, hub, last, finishAll, wait } = start(t, locked);
  hub.result = "building";
  for (const issue of [1, 2, 3]) {
    await queue.enqueue(issue);
    wait(1000);
    await queue.settle();
  }
  assert.deepEqual((await queue.pause({ issue: 1 }))![0]!.locks, [], "it won't keep the lock");
  hub.result = "queued";
  await queue.settle();
  assert.deepEqual(hub.runs.map(({ job }) => job!.issue.number), [2]);
  // It asked for the lock before the third job.
  await queue.resume({ issue: 1 });
  await queue.settle();
  await queue.finish(last());
  await finishAll();
  assert.deepEqual(hub.runs.map(({ job }) => job!.issue.number), [2, 2, 1, 1, 3, 3]);
});

test("a paused job with work keeps its lock, and one that waits for a lock doesn't hold up the others", async (t) => {
  const { queue, hub, last, finishAll } = start(t, async (job) => {
    await job.exec("prepare");
    await locked(job);
  });
  for (const issue of [1, 2, 3]) {
    await queue.enqueue(issue);
    await queue.settle();
    await queue.finish(last());
    await queue.settle();
    if (issue === 1) await queue.signal(last(), { kind: "claim" });
  }
  const [paused] = (await queue.pause({ issue: 1 }))!;
  assert.deepEqual([paused!.running, paused!.locks], [["builder"], ["jobs"]]);
  await queue.report(hub.runs.find(({ job }) => job!.issue.number === 1 && job!.name === "builder")!);
  await finishAll();
  assert.equal(hub.main.length, 1);
  await queue.pause({ issue: 2 });
  await queue.resume({ issue: 1 });
  await finishAll();
  assert.deepEqual([1, 2, 3].map((issue) => Boolean(queue.outcome(issue))), [true, false, true]);
  await queue.resume({ issue: 2 });
  await finishAll();
  assert.match(queue.outcome(2)!, /finished/);
});

test("a run that the hub lost track of can't start after its job went back to the beginning", async (t) => {
  for (const claimed of [false, true]) await t.test(claimed ? "claimed before the pause" : "claimed after it", async (t) => {
    const { queue, hub, last, finishAll, wait } = start(t, ship);
    await queue.enqueue(1);
    // Stops the object at each operation after the dispatch, so that `sent` is never saved.
    while (!hub.runs.length) {
      const saved = [...queue.storage];
      const { alarm } = queue;
      await queue.tick();
      if (!hub.runs.length) continue;
      queue.storage.clear();
      for (const [key, value] of saved) queue.storage.set(key, value);
      queue.alarm = alarm;
    }
    const orphan = last();
    if (claimed) assert.ok(await queue.signal(orphan, { kind: "claim" }));
    await queue.pause();
    await queue.settle();
    wait(1000);
    if (claimed) assert.ok(await queue.report(orphan));
    else assert.equal(await queue.signal(orphan, { kind: "claim" }), false);
    await queue.settle();
    assert.equal(hub.runs.length, 1);
    await queue.resume();
    await finishAll();
    assert.deepEqual(hub.runs.map(({ job }) => job!.name), claimed ? ["builder", "reviewer"] : ["builder", "builder", "reviewer"]);
    assert.equal(hub.main.length, 2);
  });
});

test("a run that still waits for a container when its job is paused can't start, and is sent again after it", async (t) => {
  for (const alarmed of [true, false]) await t.test(alarmed ? "after the alarm" : "before the alarm", async (t) => {
    const { queue, hub, last, finishAll } = start(t, async ({ edit, exec }) => { await edit(builder); await exec("test"); });
    await queue.enqueue(1);
    await queue.settle();
    await queue.finish(last());
    await queue.settle();
    const waiting = last();
    assert.deepEqual((await queue.pause())![0]!.running, []);
    if (alarmed) await queue.settle();
    assert.equal(await queue.signal(waiting, { kind: "claim" }), false);
    await queue.resume();
    // The alarm hasn't applied the pause yet.
    if (!alarmed) assert.equal(await queue.signal(waiting, { kind: "claim" }), false);
    await queue.settle();
    assert.equal(await queue.signal(waiting, { kind: "claim" }), false);
    await finishAll();
    assert.deepEqual(hub.runs.map(({ job }) => job!.name), ["builder", "exec", "exec"]);
    assert.match(queue.outcome(1)!, /finished/);
  });
});

/** Runs alarms until one has an effect that `reached` picks, and crashes just after it, so that nothing later is saved. */
const crashAfter = async (queue: QueueHub, reached: (effect: JobAction | Run) => boolean) => {
  const { onEffect } = queue;
  let saved: [string, unknown][] | undefined;
  queue.onEffect = (effect) => {
    if (reached(effect)) saved ??= [...queue.storage];
  };
  while (!saved) assert.ok(await queue.tick());
  queue.onEffect = onEffect;
  queue.storage.clear();
  for (const [key, value] of saved) queue.storage.set(key, value);
  queue.alarm = Date.now();
};

const isRun = (effect: JobAction | Run) => !("kind" in effect);

test("a job without work takes the current config, whenever its runner tries to claim the old run", async (t) => {
  for (const when of ["before the alarm", "after the first run was lost"]) await t.test(when, async (t) => {
    const { queue, hub, last, wait } = start(t, ship);
    await queue.enqueue(1);
    await queue.settle();
    if (when !== "before the alarm") {
      wait(10 * MINUTE);
      await queue.settle();
      assert.equal(hub.runs.length, 2);
    }
    const old = last();
    await queue.pause();
    await queue.resume();
    assert.equal(await queue.signal(old, { kind: "claim" }), false);
    const outpost = structuredClone(hub.outpost);
    outpost.agents.builder = { runtime: "claude", model: "new" };
    queue.snapshot = async () => ({ program: { main: "new", modules: {} }, outpost });
    await queue.settle();
    assert.equal((last().agent as any).model, "new");
  });
});

test("a job that is due and whose pause can't be saved is tried again once a minute", async (t) => {
  t.mock.method(console, "error", () => {});
  const { queue, last, wait } = start(t, ship);
  await queue.enqueue(1);
  await queue.settle();
  await queue.signal(last(), { kind: "claim" });
  await queue.settle();
  await queue.pause();
  const { get } = queue.storage;
  queue.storage.get = function (key) {
    if (key.startsWith("job-pauses/")) throw new Error("offline");
    return get.call(this, key);
  };
  wait(HOUR);
  await queue.settle();
  assert.equal(queue.alarm, Date.now() + MINUTE);
});

test("a job that is paused and resumed while its run is prepared doesn't send the run with the old config", async (t) => {
  const { queue, hub, last } = start(t, ship);
  const outpost = structuredClone(hub.outpost);
  outpost.agents.builder = { runtime: "claude", model: "new" };
  queue.snapshot = async () => ({ program: { main: "new", modules: {} }, outpost });
  let switched = false;
  queue.onToken = async () => {
    if (switched) return;
    switched = true;
    await queue.pause();
    await queue.resume();
  };
  await queue.enqueue(1);
  await queue.settle();
  assert.ok(switched);
  assert.equal(hub.runs.length, 1);
  assert.equal((last().agent as any).model, "new");
});

test("a job whose pause can't be saved keeps its lock", async (t) => {
  t.mock.method(console, "error", () => {});
  const { queue, hub, last, finishAll } = start(t, locked);
  for (const issue of [1, 2]) await queue.enqueue(issue);
  await queue.settle();
  await queue.signal(last(), { kind: "claim" });
  await queue.pause({ issue: 1 });
  const { get } = queue.storage;
  queue.storage.get = function (key) {
    if (key.startsWith("job-pauses/")) throw new Error("offline");
    return get.call(this, key);
  };
  await queue.settle();
  assert.equal(queue.alarm, Date.now() + MINUTE, "it tries again in a minute");
  queue.storage.get = get;
  assert.equal(hub.runs.length, 1);
  await queue.report(last());
  await queue.resume({ issue: 1 });
  await finishAll();
  assert.deepEqual(hub.runs.map(({ job }) => job!.issue.number), [1, 1, 2, 2]);
});

test("events that arrive in the wrong order can't let a paused job merge", async (t) => {
  for (const [pausedAt, resumedAt] of [[2000, 1000], [2000, 2000]] as const) for (const pauseFirst of [true, false]) {
    await t.test(`paused at ${pausedAt} and resumed at ${resumedAt}, ${pauseFirst ? "pause" : "resume"} first`, async (t) => {
      const { queue, hub, last, kinds } = start(t, ship);
      await queue.enqueue(1);
      await queue.settle();
      while (!kinds().includes("publish")) {
        await queue.finish(last());
        await queue.settle();
      }
      assert.ok(await queue.signal(last(), { kind: "claim" }));
      const pause = () => queue.pause({ issue: 1, job: "change", delivery: "d1", at: pausedAt });
      const resume = () => queue.resume({ issue: 1, job: "change", delivery: "d2", at: resumedAt });
      for (const send of pauseFirst ? [pause, resume] : [resume, pause]) await send();
      await queue.report(last());
      await queue.settle();
      assert.deepEqual(hub.main, ["base-0"]);
      assert.ok(await queue.resume({ issue: 1, job: "change", delivery: "d3", at: 3000 }));
    });
  }
  await t.test("a pause from before a resume by the CLI", async (t) => {
    const { queue, wait } = start(t, ship);
    const at = Date.now();
    wait(5000);
    await queue.resume({ issue: 1 });
    assert.equal(await queue.pause({ issue: 1, job: "change", delivery: "d1", at }), undefined);
    assert.ok(await queue.pause({ issue: 1, job: "change", delivery: "d2", at: at + 5000 }));
  });
});

test("a runner that claimed its run isn't stopped by the limit of the wait for its image", async (t) => {
  const { queue, hub, last, finishAll, wait } = start(t, async ({ edit, exec }) => { await edit(builder); await exec("test"); });
  await queue.enqueue(1);
  await queue.settle();
  await queue.finish(last());
  hub.result = "building";
  await queue.settle();
  wait(179 * MINUTE);
  hub.result = "queued";
  await crashAfter(queue, isRun);
  assert.ok(await queue.signal(last(), { kind: "claim" }));
  wait(2 * MINUTE);
  await queue.pause();
  await queue.resume();
  await queue.settle();
  assert.equal(queue.outcome(1), undefined);
  assert.ok(await queue.report(last()));
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
});

test("a wait for an image counts only the pauses since it began", async (t) => {
  const { queue, hub, last, wait } = start(t, async ({ edit, exec }) => { await edit(builder); await exec("test"); });
  const pauseFor = async (ms: number) => {
    await queue.pause();
    await queue.settle();
    wait(ms);
    await queue.resume();
    await queue.settle();
  };
  await queue.enqueue(1);
  await queue.settle();
  await queue.finish(last());
  hub.result = "building";
  await queue.settle();
  await pauseFor(48 * HOUR);
  hub.result = "queued";
  wait(MINUTE);
  await queue.settle();
  assert.equal(hub.runs.length, 2);
  hub.result = "building";
  await pauseFor(HOUR);
  wait(4 * HOUR);
  await queue.settle();
  assert.match(queue.outcome(1)!, /did not finish building/);
});

test("a comment that version 0.15.0 may have posted counts as work", async (t) => {
  const { queue, hub } = start(t, async ({ comment }) => { await comment("Hello."); });
  let snapshots = 0;
  queue.snapshot = async () => (snapshots++, { program: { main: "new", modules: {} }, outpost: hub.outpost });
  await queue.enqueue(1);
  while (queue.job(1)!.steps[0]?.kind !== "comment") await queue.tick();
  // Version 0.15.0 didn't save `begun`.
  const [key, job] = [...queue.storage].find(([key]) => key.startsWith("pending/"))! as [string, any];
  delete job.steps[0].begun;
  queue.storage.set(key, job);
  await queue.pause();
  await queue.settle();
  await queue.resume();
  await queue.settle();
  assert.equal(snapshots, 0);
  assert.match(queue.outcome(1)!, /finished/);
});

test("a run that was sent long after its step began keeps its runner when the hub loses track of it", async (t) => {
  const { queue, hub, last, finishAll, wait } = start(t, async ({ edit, exec }) => { await edit(builder); await exec("test"); });
  await queue.enqueue(1);
  await queue.settle();
  await queue.finish(last());
  while (queue.job(1)!.steps.at(-1)!.kind !== "exec") await queue.tick();
  await queue.pause();
  await queue.settle();
  wait(48 * HOUR);
  await queue.resume();
  await crashAfter(queue, isRun);
  const run = last();
  assert.ok(await queue.signal(run, { kind: "claim" }));
  wait(2000);
  await queue.settle();
  assert.equal(hub.runs.length, 2, "the command isn't sent again");
  assert.ok(await queue.report(run));
  await finishAll();
  assert.match(queue.outcome(1)!, /finished/);
});

test("no pause is lost if the alarm crashes, or if the job is resumed before the alarm", async (t) => {
  await t.test("the paused time counts from the pause", async (t) => {
    const { queue, hub, finishAll, wait } = start(t, async ({ edit, publish, checks }) => { await checks(await publish(await edit(builder)), ["ci"]); });
    hub.answer = ({ kind }) => kind === "checks" ? { kind, pending: ["ci"], failed: [] } : undefined;
    await queue.enqueue(1);
    await finishAll();
    wait(119 * MINUTE);
    await queue.settle();
    await queue.pause();
    // The repo's pause and the issue's pause overlap, and count once.
    await queue.pause({ issue: 1 });
    await queue.tick(1);
    wait(10 * MINUTE);
    await queue.resume();
    await queue.resume({ issue: 1 });
    await queue.settle();
    assert.equal(queue.outcome(1), undefined);
    wait(2 * MINUTE);
    await queue.settle();
    assert.match(queue.outcome(1)!, /Timed out/);
  });
  await t.test("a job without work still takes the current config", async (t) => {
    const { queue, hub, last } = start(t, ship);
    await queue.enqueue(1);
    await queue.pause();
    await queue.resume();
    const outpost = structuredClone(hub.outpost);
    outpost.agents.builder = { runtime: "claude", model: "new" };
    queue.snapshot = async () => ({ program: { main: "new", modules: {} }, outpost });
    await queue.settle();
    assert.equal((last().agent as any).model, "new");
  });
  await t.test("a resume doesn't wait for a runner", async (t) => {
    const { queue, hub, last } = start(t, async ({ exec, edit }) => { await Promise.all([edit(builder), exec("test")]); });
    let sent = 0;
    queue.onToken = async () => { if (++sent === 2) throw new Error("offline"); };
    t.mock.method(console, "error", () => {});
    await queue.enqueue(1);
    await queue.settle();
    assert.ok(await queue.signal(last(), { kind: "claim" }));
    await queue.pause();
    await queue.settle();
    await queue.resume();
    await queue.settle();
    assert.equal(hub.runs.length, 2);
  });
});

test("a comment that the hub hasn't begun to post isn't work, and one that it may have posted is", async (t) => {
  for (const begun of [false, true]) await t.test(begun ? "begun" : "asked for", async (t) => {
    const { queue, hub, kinds, finishAll } = start(t, async ({ comment }) => { await comment("Hello."); });
    let snapshots = 0;
    queue.snapshot = async () => (snapshots++, { program: { main: "new", modules: {} }, outpost: hub.outpost });
    await queue.enqueue(1);
    while (queue.job(1)!.steps[0]?.kind !== "comment") await queue.tick();
    if (begun) await crashAfter(queue, (effect) => !isRun(effect) && (effect as JobAction).kind === "notice");
    await queue.pause();
    await queue.settle();
    await queue.resume();
    await finishAll();
    assert.equal(snapshots, begun ? 0 : 1);
    assert.deepEqual([...hub.comments.values()].map(({ text }) => text), ["Hello.", "Job **change** finished."]);
  });
});

/** How many random schedules to run, and their first seed. More of them take longer: `ROUNDS=2000 node --test …`. */
const ROUNDS = Number(process.env.ROUNDS ?? 20);
const SEED = Number(process.env.SEED ?? 1);

test("random pauses, crashes and lost runners never start a step of a paused job, or repeat an effect", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const totals = { jobs: 0, merged: 0, crashes: 0, pauses: 0, heldTicks: 0, started: 0 };
  for (let round = SEED; round < SEED + ROUNDS; round++) {
    let seed = round * 7919;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const approved = new Set<string>();
    const queue = new QueueHub(({ edit, review, publish, merge, base, lock }) => lock("build", { limit: 2 }, async () => {
      let pull = await publish(await edit(builder));
      await lock("merge", async () => {
        for (;;) {
          const main = await base();
          if (main.sha !== pull.base) pull = await publish(await edit(builder, { at: pull, base: main }));
          const verdict = await review(reviewer, { at: pull });
          if (verdict.verdict !== "approved") pull = await publish(await edit(builder, { at: pull }));
          else if (await merge(pull, [verdict])) return;
        }
      });
    }));
    const { hub } = queue;
    queue.snapshot = async () => {
      if (random() < 0.2) throw new Error("offline");
      return { program: { main: String(round), modules: {} }, outpost: hub.outpost };
    };
    hub.answer = () => {
      if (random() < 0.04) throw new Error("offline");
      return undefined;
    };
    hub.work = (run) => {
      if (run.job!.edit) return approve(run);
      const verdict = random() < 0.7 ? "approved" : "fix";
      if (verdict === "approved") approved.add(run.job!.candidate!.head);
      return { verdict };
    };
    const count = 1 + Math.floor(random() * 4);
    const issues = Array.from({ length: count }, (_, index) => index + 1);
    const paused = (issue: number) => queue.storage.has("paused/repo/*") || queue.storage.has(`paused/issue/${issue}/*`) ||
      queue.storage.has(`paused/issue/${issue}/change`);
    /** The issues whose jobs were paused before the alarm began, so that nothing of theirs may start in it. */
    let held = new Set<number>();
    const violations: string[] = [];
    let toggling = true;
    const toggle = async () => {
      if (!toggling) return;
      const issue = random() < 0.4 ? undefined : 1 + Math.floor(random() * count);
      const job = issue && random() < 0.5 ? "change" : undefined;
      totals.pauses++;
      await (random() < 0.5 ? queue.pause({ issue, job }) : queue.resume({ issue, job }));
    };
    queue.onEffect = async (effect: JobAction | Run) => {
      const issue = !("kind" in effect) ? effect.job!.issue.number
        : effect.kind === "publish" ? effect.issue.number
        : effect.kind === "merge" ? Number(/job-(\d+)-/.exec(effect.branch)![1]) : undefined;
      // The queue catches errors of its remote calls, so an assertion here would be lost.
      if (issue ? held.has(issue) : held.size === count && (effect as JobAction).kind !== "notice") {
        violations.push(`${"kind" in effect ? effect.kind : "a run"} of a paused job, issue ${issue}`);
      }
      if (random() < 0.08) await toggle();
    };
    queue.onToken = async () => { if (random() < 0.05) await toggle(); };
    const claimed = new Set<string>();
    const dropped = new Set<string>();
    for (const issue of issues) {
      if (random() < 0.3) await queue.pause({ issue, job: "change" });
      await queue.enqueue(issue);
    }
    const isDone = () => issues.every((issue) => queue.outcome(issue));
    for (let i = 0; i < 4000 && !isDone(); i++) {
      // After a while everything is resumed, so that each job can end.
      if (i === 300) {
        toggling = false;
        for (const issue of [undefined, ...issues]) await queue.resume({ issue });
      }
      if (random() < 0.08) await toggle();
      held = new Set(issues.filter(paused));
      if (held.size) totals.heldTicks++;
      const crash = random() < 0.15;
      if (crash) totals.crashes++;
      await queue.tick(crash ? 1 + Math.floor(random() * 80) : undefined);
      assert.deepEqual(violations, [], `round ${round}`);
      for (const run of hub.runs) {
        if (dropped.has(run.id)) continue;
        const chance = random();
        if (!claimed.has(run.id)) {
          if (chance < 0.05) dropped.add(run.id);
          else if (chance < 0.5) {
            const isStarted = await queue.signal(run, { kind: "claim" });
            (isStarted ? claimed : dropped).add(run.id);
            if (isStarted) totals.started++;
            assert.ok(!isStarted || !paused(run.job!.issue.number), `round ${round}: a runner started for a paused job`);
          }
        } else if (chance < 0.02) {
          await queue.signal(run, { kind: "lost" });
          dropped.add(run.id);
        } else if (chance < 0.4) {
          assert.ok(await queue.report(run), `round ${round}: the job takes the result of a run that it let start`);
          dropped.add(run.id);
        } else await queue.signal(run, { kind: "heartbeat" });
      }
      if (random() < 0.01) hub.main.push(`push-${i}`);
      t.mock.timers.setTime(Date.now() + 20_000);
    }
    assert.ok(isDone(), `round ${round}: every job ended`);
    for (const head of hub.main.slice(1)) assert.ok(head.startsWith("push-") || approved.has(head), `round ${round}: an unapproved merge`);
    const merged = hub.main.filter((head) => hub.heads.has(head));
    const stopped = issues.map((issue) => queue.outcome(issue)!).filter((text) => !/finished/.test(text));
    for (const text of stopped) assert.match(text, /exhausted its retries|after repeated errors/, `round ${round}`);
    assert.equal(merged.length + stopped.length, count, `round ${round}: a job finished without its merge`);
    assert.equal(new Set(merged.map((head) => hub.heads.get(head)!.branch)).size, merged.length, `round ${round}: a job merged twice`);
    for (let i = 1; i < hub.main.length; i++) {
      const head = hub.heads.get(hub.main[i]!);
      if (head) assert.equal(head.base, hub.main[i - 1]);
    }
    totals.jobs += count;
    totals.merged += merged.length;
  }
  // A lost runner can end a job, but that is rare. Otherwise the steps would fail for another reason.
  assert.ok(totals.merged >= 0.9 * totals.jobs, JSON.stringify(totals));
  t.diagnostic(JSON.stringify(totals));
});

test("a limit survives a restart and stops new agents and unclaimed runs across queues", async (t) => {
  const { queue, hub, wait } = start(t, async ({ edit }) => { await edit(builder); });
  await queue.enqueue(1);
  await queue.enqueue(2);
  await queue.settle();
  const first = hub.runs.find(({ job }) => job!.issue.number === 1)!;
  const pending = hub.runs.find(({ job }) => job!.issue.number === 2)!;
  const resetsAt = Date.now() + 7 * 24 * HOUR;
  await queue.finish(first, { usageLimit: { resetsAt }, sessionId: "session" });
  // The old queue dispatched this run before the hub upgraded.
  queue.storage.set(`watch/${pending.id}`, { at: Date.now() });
  assert.equal(await queue.signal(pending, { kind: "claim" }), false);
  // Lose the shared write as if the hub stopped after saving the result.
  queue.accounts.clear();
  await queue.enqueue(3);
  await queue.settle();
  assert.equal(hub.runs.length, 2);
  assert.equal(queue.alarm, resetsAt);
  assert.equal(hub.comments.size, 3);
  assert.match(queue.outcome(1)!, /waiting.*claude.*usage limit/);
  assert.ok(queue.outcome(3)!.includes(new Date(resetsAt).toISOString()));
  const next = queue.job(1)!.steps.at(-1)!.attempt!;
  assert.equal(next.retries, 0);
  assert.notEqual(next.id, first.id);
  assert.equal(queue.job(2)!.steps.at(-1)!.attempt!.resume, undefined);

  const other = new QueueHub(async ({ edit, exec, review }) => {
    await Promise.all([edit(builder), exec("test"), review(reviewer)]);
  }, queue.accounts);
  other.hub.outpost.agents = { builder: { runtime: "claude" }, reviewer: { runtime: "other" } };
  other.hub.outpost.containers.dev.runtimes = ["claude", "other"];
  await other.enqueue(4);
  await other.settle();
  assert.deepEqual(other.hub.runs.map((run) => run.job!.name).sort(), ["exec", "reviewer"]);
  assert.match(other.outcome(4)!, /waiting/);

  wait(resetsAt - Date.now() - 1);
  await queue.settle();
  assert.equal(hub.runs.length, 2);
  wait(1);
  queue.onEffect = (effect) => {
    if ("kind" in effect) return;
    assert.equal(queue.job(effect.job!.issue.number)!.steps.at(-1)!.attempt!.id, effect.id);
  };
  await queue.settle();
  assert.equal(hub.runs.length, 5);
  const resumed = hub.runs.find(({ id }) => id === next.id)!;
  assert.deepEqual(resumed.job!.resume, { run: first.id, origin: first.id, sessionId: "session" });
  assert.equal(resumed.conversation.id, first.conversation.id);
  await queue.finish(resumed);
  await queue.settle();
  assert.match(queue.outcome(1)!, /finished/);
});

test("an implausible reset time delays the account for only 30 minutes, even after a restart", async (t) => {
  const { queue, hub, last, wait } = start(t, ship);
  await queue.enqueue(1);
  await queue.settle();
  const retry = Date.now() + 30 * MINUTE;
  await queue.finish(last(), { usageLimit: { resetsAt: Date.UTC(3000, 0, 1) } });
  assert.equal(queue.accounts.get("usage/claude"), retry);
  queue.accounts.clear();
  wait(5 * MINUTE);
  await queue.settle();
  assert.equal(queue.accounts.get("usage/claude"), retry);
  assert.equal(queue.alarm, retry);
  assert.ok(queue.outcome(1)!.includes(new Date(retry).toISOString()));
  wait(25 * MINUTE);
  await queue.settle();
  assert.equal(hub.runs.length, 2);
  const weekly = Date.now() + (7 * 24 + 1) * HOUR;
  await queue.finish(last(), { usageLimit: { resetsAt: weekly } });
  await queue.settle();
  assert.equal(queue.alarm, weekly);
});

test("limits during a pause and repeated limits keep the latest session without spending retries", async (t) => {
  const { queue, hub, last, wait } = start(t, async ({ review }) => { await review(reviewer); });
  await queue.enqueue(1);
  await queue.settle();
  const first = last();
  await queue.signal(first, { kind: "claim" });
  await queue.pause();
  await queue.report(first, { usageLimit: {}, sessionId: "original" });
  await queue.settle();
  assert.equal(queue.alarm, null);
  await queue.resume();
  await queue.settle();
  assert.equal(queue.alarm, Date.now() + 30 * MINUTE);
  assert.equal(hub.runs.length, 1);
  for (let i = 0; i < 5; i++) {
    wait(30 * MINUTE);
    await queue.settle();
    assert.equal(hub.runs.length, i + 2);
    assert.equal(last().conversation.id, first.conversation.id);
    assert.equal(last().job!.resume!.run, hub.runs[i].id);
    assert.equal(last().job!.resume!.sessionId, i ? String(i - 1) : "original");
    await queue.finish(last(), { usageLimit: { resetsAt: Date.now() - 1 }, sessionId: String(i) });
    await queue.settle();
    assert.equal(hub.comments.size, 1);
    assert.equal(queue.job(1)!.steps.at(-1)!.attempt!.retries, 0);
  }
  await queue.pause();
  await queue.settle();
  wait(HOUR);
  await queue.settle();
  assert.equal(hub.runs.length, 6);
  await queue.resume();
  await queue.settle();
  assert.equal(last().job!.resume!.sessionId, "4");
  await queue.finish(last());
  await queue.settle();
  assert.match(queue.outcome(1)!, /finished/);
});

test("an ordinary failure still gets three retries and reports the agent's reason", async (t) => {
  const { queue, hub, last } = start(t, ship);
  await queue.enqueue(1);
  for (let i = 0; i < 4; i++) {
    await queue.settle();
    assert.equal(hub.runs.length, i + 1);
    await queue.signal(last(), { kind: "claim" });
    await queue.signal(last(), { kind: "finish", report: {}, text: "Authentication failed." });
  }
  await queue.settle();
  assert.match(queue.outcome(1)!, /exhausted its retries.*Authentication failed/);
});
