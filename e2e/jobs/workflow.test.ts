import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { workflow } from "@notation/durable";
import { edit, review, run } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import shipIssue from "./workflow.ts";
import { memoryHub, until } from "./memory-hub.ts";
import { approve, fileOf } from "./world.ts";

const hubFor = (t: TestContext, options?: Parameters<typeof memoryHub>[1]) => {
  const hub = memoryHub(shipIssue, options);
  t.after(() => hub.stop());
  return hub;
};

test("one job goes from an issue to a merged pull request", async (t) => {
  const { world, start, outcome } = hubFor(t);
  await start(1);
  assert.equal(await outcome(1), "Job **feature** finished. It merged #100.");
  assert.deepEqual(world.main, ["base-0", "c1"]);
  assert.deepEqual(world.runs.map(({ name }) => name).sort(), ["builder", "npm run test:live", "reviewer"]);
  assert.equal(world.comments.get("job-1")!.text, "Job **feature** finished. It merged #100.");
});

test("ten jobs build four at a time, test and review together, and merge in turn", async (t) => {
  const { world, start, outcome } = hubFor(t);
  // The tests and reviews take longer than the builds, so they pile up.
  world.duration = (run) => run.edit ? 30 : 1_500;
  const issues = Array.from({ length: 10 }, (_, i) => i + 1);
  await Promise.all(issues.map((issue) => start(issue)));
  for (const issue of issues) assert.match(await outcome(issue), /It merged/);
  assert.equal(world.peak("build"), 4);
  assert.ok(world.peak("review") > 4, "the limit on builds doesn't limit the reviews");
  assert.ok(world.moments.some((moment) => moment.some((what) => what === "live 1") && moment.some((what) => what === "review 1")));
  // A place is free as soon as a pull request is open, so a fifth build runs beside the first reviews.
  assert.ok(world.moments.some((moment) => moment.some((what) => what.startsWith("build")) && moment.some((what) => what.startsWith("review"))));
  assert.equal(world.main.length, 11);
  assert.deepEqual(Object.keys(world.commits.get(world.main.at(-1)!)!.files).sort(), ["shared.ts", ...issues.map(fileOf)].sort());
  assert.equal(world.runs.length, 30, "no agent runs again because main moved");
  t.diagnostic(`peaks: build ${world.peak("build")}, live ${world.peak("live")}, review ${world.peak("review")}`);
});

test("after main moved, the hub merges it and the earlier review counts once GitHub's checks pass again", async (t) => {
  const { world, start, outcome } = hubFor(t);
  world.work = (run) => {
    if (!run.edit && !run.command) world.push({ "other.ts": "1" });
    return approve(run);
  };
  await start(1);
  assert.match(await outcome(1), /It merged #100/);
  assert.deepEqual(world.actions.map(({ kind }) => kind).filter((kind) => kind !== "notice"),
    ["base", "publish", "checks", "base", "update", "checks", "merge"]);
  assert.deepEqual(world.commits.get(world.main.at(-1)!)!.parents, ["c1", "c2"]);
  assert.equal(world.runs.length, 3);
});

test("a conflict leaves the merge turn, and the builder repairs it before a new review", async (t) => {
  const { world, start, outcome } = hubFor(t);
  let moved = false;
  world.work = (run) => {
    if (!run.edit && !run.command && run.issue.number === 1 && !moved) {
      moved = true;
      world.push({ [fileOf(1)]: "from a person" });
    }
    return approve(run);
  };
  await start(1);
  assert.match(await outcome(1), /It merged/);
  const builds = world.runs.filter(({ edit }) => edit);
  assert.equal(builds.length, 2);
  assert.match(String(builds[1].context!.findings), /conflicts/);
  assert.equal(builds[1].base.sha, "c2", "the builder gets the new main to merge");
  assert.equal(world.runs.filter(({ verdicts }) => verdicts).length, 2, "the repaired commit is reviewed again");
});

test("checks that fail after the update send the job back to the builder, and another job merges meanwhile", async (t) => {
  const { world, start, outcome } = hubFor(t);
  const updated = new Set<string>();
  world.ci = (head) => {
    const { parents } = world.commits.get(head)!;
    const isUpdate = world.pulls.some((pull) => pull.head === head) && parents.length === 2 && world.main.includes(parents[1]);
    if (isUpdate && !updated.size) updated.add(head);
    return updated.has(head) ? "failure" : "success";
  };
  await Promise.all([start(1), start(2)]);
  assert.match(await outcome(1), /It merged/);
  assert.match(await outcome(2), /It merged/);
  assert.equal(updated.size, 1);
  assert.equal(world.runs.filter(({ edit }) => edit).length, 3);
});

test("a job stops after four rounds, and frees its locks", async (t) => {
  const { world, start, outcome } = hubFor(t);
  world.work = (run) => run.issue.number === 1 && run.verdicts ? { verdict: "fix", summary: "Not yet." } : approve(run);
  await start(1);
  assert.match(await outcome(1), /Job \*\*feature\*\* stopped\. The change was not ready after 4 rounds\. Not yet\./);
  assert.equal(world.runs.filter(({ edit }) => edit).length, 4);
  assert.equal(world.main.length, 1);
  await start(2);
  assert.match(await outcome(2), /It merged/);
});

test("a pull request whose conflict keeps GitHub's checks from starting goes back to the builder", async (t) => {
  const { world, start, outcome } = hubFor(t);
  world.ci = (head) => head === "c1" ? "pending" : "success";
  world.work = (run) => {
    if (run.command && world.main.length === 1) world.push({ [fileOf(1)]: "from a person" });
    return approve(run);
  };
  let clock = Date.now();
  world.now = () => clock;
  await start(1);
  await until(() => world.main.length === 2);
  const timer = setInterval(() => { clock += 30_000; }, 5);
  t.after(() => clearInterval(timer));
  assert.match(await outcome(1), /It merged/);
  assert.equal(world.runs.filter(({ edit }) => edit).length, 2);
});

test("an agent that is blocked stops the job with its reason", async (t) => {
  const { world, start, outcome } = hubFor(t);
  world.work = (run) => run.edit ? { verdict: "blocked", summary: "No permission." } : approve(run);
  await start(1);
  assert.match(await outcome(1), /Job \*\*feature\*\* stopped\. builder was blocked\. No permission\./);
});

test("each step asks for its own container, and the others use the job's", async (t) => {
  const hub = memoryHub(workflow<any, string>(async function* (step) {
    const main = yield* step.call("main", github.base());
    const pull = yield* step.call("publish", github.publish(yield* step.call("edit", edit({ id: "builder" }, { at: main, container: { id: "large" } }))));
    yield* step.all("verify", [
      step.call("review", review({ id: "reviewer" }, { at: pull, container: { id: "small" } })),
      step.call("live", run("npm test", { at: pull, container: { id: "browser" } })),
      step.call("lint", run("npm run lint", { at: pull })),
    ]);
    return "It ran.";
  }));
  t.after(() => hub.stop());
  await hub.start(1);
  assert.match(await hub.outcome(1), /It ran/);
  assert.deepEqual(Object.fromEntries(hub.world.runs.map(({ name, container }) => [name, container])), { builder: "large", reviewer: "small", "npm test": "browser", "npm run lint": undefined });
});
