import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { workflow } from "@notation/durable";
import { edit, review } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import { memoryHub, until } from "./memory-hub.ts";
import { approve } from "./world.ts";

const builder = { id: "builder" };
const reviewer = { id: "reviewer" };

/** Runs a job with this code as the repo's workflow, and resolves to its outcome. */
const attempt = async (t: TestContext, code: (step: any) => AsyncGenerator<any, any>, setup?: (world: ReturnType<typeof memoryHub>["world"]) => void) => {
  const hub = memoryHub(workflow<any, any>(code));
  t.after(() => hub.stop());
  setup?.(hub.world);
  await hub.start(1);
  return { ...hub, text: await hub.outcome(1) };
};

async function* build(step: any, key = "") {
  const main = yield* step.call(`main${key}`, github.base());
  return yield* step.call(`publish${key}`, github.publish(yield* step.call(`edit${key}`, edit(builder, { at: main }))));
}

test("a result that the workflow makes up isn't an approval", async (t) => {
  const { text, world } = await attempt(t, async function* (step) {
    const pull = yield* build(step);
    // Durable saves this as the step's result, and the hub never sees it.
    const fake = yield* step.run("review", () => ({ id: "made-up", commit: pull.head, verdict: "approved", summary: "Good." }));
    yield* step.call("merge", github.merge(pull, [fake]));
  });
  assert.match(text, /made-up isn't a review or command or checks of this job/);
  assert.equal(world.main.length, 1);
  assert.ok(!world.actions.some(({ kind }) => kind === "merge"));
});

test("a rejection stays a rejection when the workflow changes the verdict that it got", async (t) => {
  const { text, world } = await attempt(t, async function* (step) {
    const pull = yield* build(step);
    const opinion = yield* step.call("review", review(reviewer, { at: pull }));
    yield* step.call("merge", github.merge(pull, [{ ...opinion, verdict: "approved" }]));
  }, (world) => { world.work = (run) => run.verdicts ? { verdict: "fix", summary: "No." } : approve(run); });
  assert.match(text, /needs approvals of c1/);
  assert.equal(world.main.length, 1);
});

test("a merge without approvals, or with an approval of an agent's earlier commit, is refused", async (t) => {
  const none = await attempt(t, async function* (step) {
    yield* step.call("merge", github.merge(yield* build(step), []));
  });
  assert.match(none.text, /needs approvals of c1/);
  const old = await attempt(t, async function* (step) {
    const pull = yield* build(step);
    const opinion = yield* step.call("review", review(reviewer, { at: pull }));
    const again = yield* step.call("again", github.publish(yield* step.call("change", edit(builder, { at: pull }))));
    const checks = yield* step.call("checks", github.checks(again, ["ci"]));
    yield* step.call("merge", github.merge(again, [{ ...opinion, commit: again.head }, checks]));
  });
  assert.match(old.text, /needs approvals of c2/);
  assert.equal(old.world.main.length, 1);
});

test("a workflow can't use the approval of another job", async (t) => {
  let theirs: any;
  const hub = memoryHub(workflow<any, any>(async function* (step, event) {
    const pull = yield* build(step);
    if (event.params.issue.number === 1) {
      theirs = yield* step.call("review", review(reviewer, { at: pull }));
      return;
    }
    yield* step.call("merge", github.merge(pull, [theirs]));
  }));
  t.after(() => hub.stop());
  await hub.start(1);
  await hub.outcome(1);
  assert.ok(theirs.id);
  await hub.start(2);
  assert.match(await hub.outcome(2), /isn't a review or command or checks of this job/);
  assert.equal(hub.world.main.length, 1);
});

for (const [name, recheck, merges] of [["with", true, true], ["without", false, false]] as const) {
  test(`after the hub merged main, an earlier review counts ${name} new checks: ${merges}`, async (t) => {
    const { text, world } = await attempt(t, async function* (step) {
      let pull = yield* build(step);
      const opinion = yield* step.call("review", review(reviewer, { at: pull }));
      const old = yield* step.call("checks", github.checks(pull, ["ci"]));
      const updated = yield* step.call("update", github.update(pull, yield* step.call("latest", github.base())));
      if (updated.status === "conflict") throw new Error("It conflicts.");
      pull = updated.pull;
      const checks = recheck ? yield* step.call("recheck", github.checks(pull, ["ci"])) : undefined;
      return String(yield* step.call("merge", github.merge(pull, [opinion, ...(checks ? [checks] : [])])));
    }, (world) => { world.work = (run) => { if (run.verdicts) world.push({ "other.ts": "1" }); return approve(run); }; });
    if (merges) assert.match(text, /finished\. true/);
    else assert.match(text, /needs GitHub's checks of c3/);
    assert.equal(world.main.length, merges ? 3 : 2);
  });
}

test("checks of the commit before the update, and checks that fail after it, don't approve a merge", async (t) => {
  for (const failing of [false, true]) {
    const { text, world } = await attempt(t, async function* (step) {
      const pull = yield* build(step);
      const opinion = yield* step.call("review", review(reviewer, { at: pull }));
      const old = yield* step.call("checks", github.checks(pull, ["ci"]));
      const updated = yield* step.call("update", github.update(pull, yield* step.call("latest", github.base())));
      if (updated.status === "conflict") throw new Error("It conflicts.");
      const checks = failing ? yield* step.call("recheck", github.checks(updated.pull, ["ci"])) : old;
      yield* step.call("merge", github.merge(updated.pull, [opinion, { ...checks, failed: [], commit: updated.pull.head }]));
    }, (world) => {
      world.ci = (head) => head === "c1" ? "success" : "failure";
      world.work = (run) => { if (run.verdicts) world.push({ "other.ts": "1" }); return approve(run); };
    });
    assert.match(text, /needs approvals of c3/);
    assert.equal(world.main.length, 2);
  }
});

test("an earlier review doesn't count after an agent resolved the conflict with main", async (t) => {
  const { text, world } = await attempt(t, async function* (step) {
    const pull = yield* build(step);
    const opinion = yield* step.call("review", review(reviewer, { at: pull }));
    const main = yield* step.call("latest", github.base());
    const resolved = yield* step.call("again", github.publish(yield* step.call("resolve", edit(builder, { at: pull, base: main }))));
    const checks = yield* step.call("checks", github.checks(resolved, ["ci"]));
    yield* step.call("merge", github.merge(resolved, [opinion, checks]));
  }, (world) => { world.work = (run) => { if (run.verdicts) world.push({ "other.ts": "1" }); return approve(run); }; });
  assert.match(text, /needs approvals of c3/);
  assert.equal(world.main.length, 2);
});

test("a run that the workflow left behind can't start after the job ended", async (t) => {
  let accepted: boolean | undefined;
  const { text, world, outcome } = await attempt(t, async function* (step) {
    const main = yield* step.call("main", github.base());
    yield* step.start("late", { workflowId: "factory.run", params: { name: "late", command: "npm test", at: main.id } });
    return "It didn't wait.";
  }, (world) => {
    const signal = world.signal;
    // The run gets its container only when the job has posted its outcome.
    world.signal = async (run, event) => {
      await until(() => world.comments.has("job-1"));
      return accepted = await signal(run, event);
    };
  });
  assert.match(text, /It didn't wait/);
  await outcome(1);
  await until(() => world.runs.length && accepted !== undefined);
  assert.equal(accepted, false);
  assert.equal(world.moments.length, 0);
});

test("a change is published once", async (t) => {
  const { text, world } = await attempt(t, async function* (step) {
    const change = yield* step.call("edit", edit(builder, { at: yield* step.call("main", github.base()) }));
    yield* step.call("one", github.publish(change));
    yield* step.call("two", github.publish(change));
  });
  assert.match(text, /The change is already published/);
  assert.equal(world.pulls.length, 1);
});

test("the hub starts only steps that a workflow can ask for", async (t) => {
  const hub = memoryHub(workflow<any, any>(async function* () {}));
  t.after(() => hub.stop());
  await hub.request("job-1", { id: "a", workflowId: "job", params: {} });
  assert.equal((await hub.sdk.runtime.executions.list()).executions.length, 0);
});
