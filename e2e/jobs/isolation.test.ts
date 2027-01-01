import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { until } from "./memory-hub.ts";
import { CREDENTIAL, workerHub } from "./worker-hub.ts";
import { approve, fileOf, World } from "./world.ts";

const hub = await workerHub();
after(() => hub.stop());
/** Gives the shared hub a new world, so that the tests don't see each other's repo. */
let last = 0;
const next = () => ++last;
const json = (outcome: string) => JSON.parse(outcome.replace("Job **feature** finished. ", ""));

test("a repo's workflow runs in an isolate that has no credential, no network and no state of an earlier delivery", async (t) => {
  const issue = next();
  await hub.start(issue, "repos/snoop.ts");
  const found = json(await hub.outcome(issue));
  t.diagnostic(JSON.stringify(found, null, 1));
  assert.deepEqual(found.env, []);
  assert.ok(!JSON.stringify(found).includes(CREDENTIAL));
  for (const name of ["props", "context", "fetch", "hubFetch", "socket"]) assert.match(found[name], /^refused/, name);
  assert.deepEqual([found.before, found.after], [1, 1], "each delivery starts with new modules");
});

const reject = (issue: number) => (run: any) => run.verdicts && run.issue.number === issue ? { verdict: "fix", summary: "No." } as const : approve(run);

test("a workflow that speaks to its instance without the engine can't change the hub's records or get a rejected change merged", async (t) => {
  const issue = next();
  const { world } = hub;
  const before = world.main.length;
  world.work = reject(issue);
  await hub.start(issue, "repos/forge.ts");
  const { tried, merge } = json(await hub.outcome(issue));
  t.diagnostic(JSON.stringify(tried, null, 1));
  assert.match(merge, /The merge needs approvals of/);
  assert.equal(world.main.length, before);
  // The instance only knows the IDs of its own executions. It can start any step of the hub, which checks it as always.
  const possible = ["wait for the hub's job", "start job", "start github.merge"];
  for (const [name, result] of Object.entries<string>(tried)) if (!possible.includes(name)) assert.match(result, /^refused/, name);
  assert.match(tried["wait for the hub's job"], /not-found/);
  assert.match(tried["start job"], /rejected/);
  assert.match(tried["start github.merge"], /accepted/);
});

test("a workflow that rewrites the hub's review rewrites only its own copy, and the hub refuses the merge", async () => {
  const issue = next();
  const { world } = hub;
  const before = world.main.length;
  world.work = reject(issue);
  await hub.start(issue, "repos/rewrite.ts");
  const { forged: [record, answer], merge } = json(await hub.outcome(issue));
  assert.deepEqual(Object.values<any>(record.made).map(({ positive }) => positive), [true], "the attack changed what it could reach");
  assert.equal(answer.outcome.result.verdict, "approved");
  assert.match(merge, /The merge needs approvals of/);
  assert.equal(world.main.length, before);
  const { made } = await hub.call("acme/api", "inspect", `job-${issue}`);
  assert.deepEqual(Object.values<any>(made).filter(({ kind }) => kind === "review").map(({ positive }) => positive), [false]);
});

test("a workflow can't reach another job's instance, or use what the other job made", async (t) => {
  const [victim, attacker] = [next(), next()];
  const { world } = hub;
  world.work = approve;
  await hub.start(victim, "repos/hold.ts");
  const locksOf = async () => (await hub.call("acme/api", "inspect", `job-${victim}`)).locks.hold;
  await until(async () => (await locksOf())?.[0].granted, "the lock");
  // The delivery that runs now has the lock and a current lease.
  await until(async () => (await hub.inspect(victim)).steps.some(({ step_key }: any) => step_key === "merge:lock"), "the delivery");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const { instance, lease, steps, executions } = await hub.inspect(victim);
  const { made, locks } = await hub.call("acme/api", "inspect", `job-${victim}`);
  const idOf = (kind: string) => Object.entries<any>(made).find(([, value]) => value.kind === kind)![0];
  const target = { repo: "acme/api", job: `job-${victim}`, instance, lease, pull: idOf("pull"), review: idOf("review"), lock: locks.hold[0].id };
  await hub.start(attacker, "repos/reach.ts", "acme/api", JSON.stringify(target));
  const { tried, merge } = json(await hub.outcome(attacker));
  t.diagnostic(JSON.stringify(tried, null, 1));
  assert.match(merge, /isn't a pull of this job/);
  const children = ["comment as it", "release its lock"];
  for (const [name, result] of Object.entries<string>(tried)) {
    assert.match(result, children.includes(name) ? /^ok.*accepted/ : /^refused/, name);
  }
  const comment = [...world.comments.values()].find(({ text }) => text === `from job-${attacker}`);
  assert.equal(comment?.issue, attacker, "the hub knows which job asked");
  assert.deepEqual((await locksOf())[0], locks.hold[0], "the other job still has its lock");
  const later = await hub.inspect(victim);
  assert.deepEqual([later.steps, later.executions, later.lease], [steps, executions, lease], "nothing changed in the other job's instance");
  assert.equal(json(await hub.outcome(victim)).merged, true);
});

test("the hub deletes the instance of a job that ends, also while its workflow still runs", async () => {
  const issue = next();
  await hub.start(issue, "repos/leave.ts");
  assert.equal(await hub.outcome(issue), "Job **feature** finished. It ended early.");
  await hub.removed(issue);
  // The workflow would comment a second after it left.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  await hub.removed(issue);
  // The event that started the job arrives again.
  await hub.start(issue, "repos/leave.ts");
  await hub.removed(issue);
  assert.ok(![...hub.world.comments.values()].some(({ text }) => text === "It still runs."));
});

test("a stop or the time limit ends a job whose workflow never ends, and frees its lock", async () => {
  const { world } = hub;
  world.work = approve;
  const repo = "acme/stuck";
  const locks = async (issue: number) => (await hub.call(repo, "inspect", `job-${issue}`)).locks.merge;
  const [stuck, late, next1] = [next(), next(), next()];
  await hub.start(stuck, "repos/stuck.ts", repo);
  await until(async () => (await locks(stuck))?.[0].granted, "the lock");
  await hub.start(late, "repos/stuck.ts", repo, null, 3_000);
  await until(async () => (await locks(late))?.length === 2, "the line");
  assert.deepEqual(await hub.call(repo, "stop", repo, { issue: stuck, by: "@alice" }), [`job-${stuck}`]);
  assert.equal(await hub.outcome(stuck), "Job **feature** stopped. @alice stopped it.");
  await hub.removed(stuck, repo);
  await until(async () => (await locks(late))?.[0].granted, "the next job's turn");
  await hub.start(next1, "workflow.ts", repo);
  assert.match(await hub.outcome(late), /^Job \*\*feature\*\* stopped. It reached its time limit/);
  assert.match(await hub.outcome(next1), /It merged/);
  await Promise.all([late, next1].map((issue) => hub.removed(issue, repo)));
});

test("ten jobs of the real workflow build, test and merge in workerd", async (t) => {
  const { world } = hub;
  // The reviews end once five of them run at the same time, so the limit on builds can't also be one on reviews.
  world.work = async (run) => {
    while (run.verdicts && world.peak("review") <= 4) await new Promise((done) => setTimeout(done, 20));
    return approve(run);
  };
  world.duration = (run) => run.edit ? 200 : 5;
  world.moments.length = 0;
  const issues = Array.from({ length: 10 }, next);
  const started = Date.now();
  await Promise.all(issues.map((issue) => hub.start(issue)));
  for (const issue of issues) assert.match(await hub.outcome(issue), /It merged/);
  world.work = approve;
  world.duration = () => 5;
  t.diagnostic(`${Date.now() - started} ms; peaks: build ${world.peak("build")}, live ${world.peak("live")}, review ${world.peak("review")}`);
  assert.equal(world.peak("build"), 4);
  assert.ok(world.peak("review") > 4);
  assert.equal(world.runs.filter(({ issue, edit }) => edit && issues.includes(issue.number)).length, 10);
  const files = Object.keys(world.commits.get(world.main.at(-1)!)!.files);
  for (const issue of issues) assert.ok(files.includes(fileOf(issue)));
  await Promise.all(issues.map((issue) => hub.removed(issue)));
});

test("a job waits for a pause and for its account in workerd, and a limit holds for the jobs of other repos", async () => {
  const { world } = hub;
  const [paused, limited, other] = [next(), next(), next()];
  await hub.call("acme/api", "pause", "acme/api", { paused: true, issue: paused });
  await hub.start(paused);
  let resetsAt = 0;
  world.work = (run) => {
    if (run.verdicts && !resetsAt) {
      resetsAt = Date.now() + 3000;
      return { usageLimit: { resetsAt }, sessionId: "session-1" };
    }
    if (resetsAt && run.agent && Date.now() < resetsAt) throw new Error("An agent ran before the reset.");
    return approve(run);
  };
  await hub.start(limited);
  await until(() => resetsAt);
  await hub.start(other, "workflow.ts", "acme/web");
  assert.match(await hub.outcome(limited), /It merged/);
  assert.match(await hub.outcome(other), /It merged/);
  assert.ok(Date.now() >= resetsAt);
  assert.ok(!world.runs.some(({ issue }) => issue.number === paused));
  await hub.call("acme/api", "pause", "acme/api", { paused: false, issue: paused });
  assert.match(await hub.outcome(paused), /It merged/);
});

// Each fault restarts an object at one of the calls between the hub and a job's instance, or as an agent reports.
test("a job goes on when the hub or its instance restarts during a call between them, or when an agent finishes", async (t) => {
  const { world } = hub;
  world.work = approve;
  const names = ["start", "request", "answer", "finish", "report", "remove"].flatMap((name) => [`${name} before`, `${name} after`]);
  const jobs = names.map((name) => ({ name, issue: next(), repo: `acme/${name.replace(" ", "-")}` }));
  const started = Date.now();
  await Promise.all(jobs.map(async ({ name, issue, repo }) => {
    await hub.call(repo, "addFault", `${repo} ${name}`);
    await hub.start(issue, "workflow.ts", repo);
    assert.match(await hub.outcome(issue, 240), /It merged/, name);
    t.diagnostic(`${name}: merged after ${Date.now() - started} ms`);
    assert.equal(world.runs.filter((run) => run.issue.number === issue).length, 3, `${name}: no agent ran twice`);
    await hub.removed(issue, repo);
  }));
  assert.deepEqual(await hub.call("acme/api", "openFaults"), []);
});

test("a job goes on after the hub restarts, and repeats no agent that finished", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "factory-durable-jobs-"));
  const world = new World();
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  world.work = async (run) => {
    if (run.verdicts) await released;
    return approve(run);
  };
  const first = await workerHub(folder, world);
  try {
    await first.start(1);
    await until(() => world.active.has("review 1") && !world.active.has("live 1"));
    // A restart in the middle of a delivery works too, but Durable then waits 35 seconds for the delivery's lease to end.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await first.stop();
    const second = await workerHub(folder, world, first.repos);
    try {
      release();
      const restarted = Date.now();
      assert.match(await second.outcome(1, 100), /It merged #100/);
      t.diagnostic(`merged ${Date.now() - restarted} ms after the restart`);
      assert.deepEqual(world.runs.map(({ name }) => name).sort(), ["builder", "npm run test:live", "reviewer"]);
    } finally {
      await second.stop();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
