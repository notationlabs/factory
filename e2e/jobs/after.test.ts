import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { workflow } from "@notation/durable";
import { edit } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import { memoryHub, until } from "./memory-hub.ts";
import { approve } from "./world.ts";
import shipIssue from "./workflow.ts";

// What a job does for other repos, and what it leaves behind.

const hubFor = (t: TestContext, repoWorkflow: any = shipIssue) => {
  const hub = memoryHub(repoWorkflow);
  t.after(() => hub.stop());
  return hub;
};

/** Builds a change, and creates an issue in `repo` with the builder's notes. */
const noting = (repo: string) => workflow<any, string>(async function* (step) {
  const main = yield* step.call("main", github.base());
  const change = yield* step.call("edit", edit({ id: "builder" }, { at: main, notes: "What the docs don't say" }));
  const pull = yield* step.call("publish", github.publish(change));
  try {
    const { url } = yield* step.call("issue", github.createIssue({ repo, title: "Missing facts", body: change.notes!, pull }));
    return `It created ${url}.`;
  } catch (error) {
    return `It created no issue. ${((error as Error).cause as Error).message}`;
  }
});

test("a job creates an issue in another repo with an agent's notes, and the hub checks the repo", async (t) => {
  for (const [repo, expected] of [["acme/docs", /created https:\/\/github.com\/acme\/docs\/issues\/1\./], ["acme/secret", /no issue\. Add acme\/secret to the issueRepos/]] as const) {
    const { world, start, outcome } = hubFor(t, noting(repo));
    world.work = (run) => ({ ...approve(run), notes: "The limit is 10." });
    await start(1);
    assert.match(await outcome(1), expected);
    assert.equal(world.runs[0].notes, "What the docs don't say");
    const facts = world.issues.map(({ to, title, text, issue, pull }) => ({ to, title, text, issue, pull }));
    assert.deepEqual(facts, repo === "acme/docs" ? [{ to: repo, title: "Missing facts", text: "The limit is 10.", issue: 1, pull: 100 }] : []);
  }
});

test("an agent's notes don't reach a workflow that didn't ask for them", async (t) => {
  const { world, start, outcome } = hubFor(t, workflow<any, string>(async function* (step) {
    return JSON.stringify(yield* step.call("edit", edit({ id: "builder" }, { at: yield* step.call("main", github.base()) })));
  }));
  world.work = (run) => ({ ...approve(run), notes: "A note." });
  await start(1);
  assert.doesNotMatch(await outcome(1), /note/);
});

test("a job that stops closes its pull request, and one that merged leaves no files", async (t) => {
  const { world, start, outcome, stopJobs } = hubFor(t);
  world.ci = (head) => world.pulls.find((pull) => pull.head === head)?.branch.includes("job-1-") ? "pending" : "success";
  await start(1);
  await until(() => world.actions.some(({ kind }) => kind === "checks"));
  assert.equal(world.saved.length, 1);
  await stopJobs(1, "@alice");
  await outcome(1);
  await until(() => world.pulls[0].closed);
  assert.equal(world.comments.get("job-1")!.text, "Job **feature** stopped. @alice stopped it. It closed #100. Reopen it to go on with the change by hand.");
  await start(2);
  assert.match(await outcome(2), /It merged #101/);
  assert.equal(world.pulls[1].closed, undefined);
  assert.deepEqual(world.saved, []);
});

test("a job that stops while GitHub opens its pull request closes that one too", async (t) => {
  const { world, start, outcome, stopJobs } = hubFor(t);
  const act = world.act.bind(world);
  let opening = false;
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  world.act = async (action) => {
    if (action.kind !== "publish") return act(action);
    opening = true;
    await opened;
    return act(action);
  };
  await start(1);
  await until(() => opening);
  await stopJobs(1, "@alice");
  await outcome(1);
  assert.equal(world.pulls.length, 0);
  open();
  await until(() => world.pulls[0]?.closed, "the pull request to close");
});

test("a pull request that someone pushed to stays open", async (t) => {
  const { world, start, outcome, stopJobs } = hubFor(t);
  world.ci = () => "pending";
  await start(1);
  await until(() => world.actions.some(({ kind }) => kind === "checks"));
  world.pulls[0].head = world.commit([world.pulls[0].head], { "a.ts": "from a person" });
  await stopJobs(1, "@alice");
  await outcome(1);
  assert.equal(world.pulls[0].closed, undefined);
  assert.equal(world.comments.get("job-1")!.text, "Job **feature** stopped. @alice stopped it.");
});

test("a stop during an update closes the pull request with its new commit", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const act = world.act.bind(world);
  world.act = async (action) => {
    const result = await act(action);
    if (action.kind === "update") {
      await hub.stopJobs(1, "@alice");
      // The job's own clean-up looks for the commit from before the update.
      await until(() => world.comments.has("job-1"));
    }
    return result;
  };
  let moved = false;
  world.work = (run) => {
    if (run.verdicts && !moved) {
      moved = true;
      world.push({ "other.ts": "1" });
    }
    return approve(run);
  };
  await hub.start(1);
  await hub.outcome(1);
  await until(() => world.pulls[0].closed);
});

test("a job that can't post its outcome still cleans up", async (t) => {
  const hub = hubFor(t);
  const { world } = hub;
  const act = world.act.bind(world);
  world.act = (action) => action.kind === "notice" && action.marker === "job-1" ? { kind: "blocked", reason: "The issue is locked." } : act(action);
  await hub.start(1);
  assert.match(await hub.outcome(1), /It merged/);
  assert.deepEqual(world.saved, []);
});

test("a job that stops after several versions of its pull request closes the last one", async (t) => {
  // The IDs of the versions are random, so a wrong order would show in some of the jobs.
  const hub = hubFor(t, workflow<any, any>(async function* (step) {
    const main = yield* step.call("main", github.base());
    let pull = yield* step.call("publish", github.publish(yield* step.call("edit", edit({ id: "builder" }, { at: main }))));
    for (const n of [1, 2, 3]) pull = yield* step.call(`publish:${n}`, github.publish(yield* step.call(`edit:${n}`, edit({ id: "builder" }, { at: pull }))));
    throw new Error("It failed.");
  }));
  const issues = [1, 2, 3, 4, 5, 6];
  await Promise.all(issues.map((issue) => hub.start(issue)));
  for (const issue of issues) {
    await hub.outcome(issue);
    assert.match(hub.world.comments.get(`job-${issue}`)!.text, /It failed\. It closed #/);
  }
  assert.ok(hub.world.pulls.every(({ closed }) => closed));
});
