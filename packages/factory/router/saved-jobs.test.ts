import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Agent } from "../contracts/outpost.ts";
import { runNodes } from "../workflows/reviewed-pull-request.ts";
import { hasMerged, signalJob, type JobWatch } from "./jobs.ts";
import { isOldJob, readOldJob, upgradeJob, type OldJob } from "./saved-jobs.ts";
import { JobHub } from "./test/job-hub.ts";

/** A checkpoint of version 0.14.1, and the code host at the same time. */
type Checkpoint = {
  job: OldJob;
  watches: [string, JobWatch][];
  main: string[];
  heads: [string, { branch: string; base: string; date: string }][];
  comments: [string, { issue: number; text: string }][];
  done?: true;
};

// The file has every checkpoint that the `advanceJob` of the tag v0.14.1 made for some jobs. Each one has only the
// fields that changed since the one before it.
const recorded = JSON.parse(readFileSync(new URL("./test/saved-by-0.14.1.json", import.meta.url), "utf8")) as
  Record<"merged" | "repaired" | "moved" | "blocked", Record<string, any>[]>;
const checkpoints = (scenario: keyof typeof recorded) => {
  let last: any = { job: {} };
  return recorded[scenario].map(({ job = {}, ...host }) => {
    const present = (value: object) => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null));
    last = { ...present({ ...last, ...host }), job: present({ ...last.job, ...job }) };
    return structuredClone(last) as Checkpoint;
  });
};

/** A hub that was upgraded when the queue had saved `job` and the code host was as in `host`. */
const upgraded = (state: Checkpoint, host: Checkpoint) => {
  const { job, watches } = structuredClone(state);
  assert.ok(isOldJob(job));
  const { nodes, requiredChecks } = job.workflow;
  const hub = new JobHub(runNodes(nodes.map((node) => ({ ...node, agent: { id: node.agent } as Agent })), { requiredChecks }));
  hub.outpost.jobs = { change: job.workflow } as any;
  hub.main.splice(0, Infinity, ...host.main);
  for (const [head, value] of host.heads) hub.heads.set(head, value);
  for (const [marker, value] of host.comments) hub.comments.set(marker, value);
  for (const [id, watch] of watches) hub.watches.set(id, watch);
  hub.saved.push(JSON.stringify(upgradeJob(job, hub.now)));
  return hub;
};

/** Reports from the runners that were running at the upgrade, in the form of 0.14.1. */
const reportOld = (hub: JobHub, { job }: Checkpoint) => {
  for (const [id, attempt] of Object.entries(job.attempts)) {
    const watch = hub.watches.get(attempt.id);
    if (!watch || watch.end || !(watch.claimed || attempt.sent)) continue;
    signalJob(watch, { kind: "claim" }, hub.now);
    const node = job.workflow.nodes.find((node) => node.id === id)!;
    assert.ok(signalJob(watch, { kind: "finish", text: "", report: {
      commit: job.candidate?.head ?? job.base!.sha,
      job: { verdict: "approved", summary: "From an old runner.", ...(node.check && { tests: [{ name: "live", status: "passed" }] }) },
      ...(!node.needs.length && { files: [{ path: "README.md", mode: "100644", content: attempt.id }] }),
    } }, hub.now));
  }
};

const merges = (hub: JobHub) => hub.main.filter((head) => hub.heads.has(head)).length;

for (const scenario of ["merged", "repaired", "moved", "blocked"] as const) {
  test(`a job continues from each checkpoint of 0.14.1 without repeating its effects: ${scenario}`, async () => {
    const states = checkpoints(scenario);
    for (const [index, state] of states.entries()) {
      const next = states[index + 1];
      // The hub can stop after a remote call and before it saves the job. The old runners report before or after the hub
      // has read the job again.
      for (const [host, late] of [[state, index % 2 === 0], ...(next ? [[next, index % 2 === 1] as const] : [])] as const) {
        const { job } = state;
        const at = `checkpoint ${index} ${JSON.stringify({ late, crashed: host !== state })}`;
        const hub = upgraded(state, host);
        if (late) for (let i = 0; i < 4; i++) await hub.tick();
        reportOld(hub, state);
        await hub.settle();
        const outcome = hub.outcome();
        assert.ok(outcome, at);
        if (job.outcome) {
          assert.equal(outcome, job.outcome, at);
          assert.equal(hub.runs.length, 0, at);
          assert.deepEqual(new Set(hub.actions.map(({ kind }) => kind)), new Set(["notice"]), at);
        } else {
          assert.match(outcome, scenario === "blocked" && Object.values(hub.job().steps).some(({ error }) => error) ? /blocked/ : /finished.*merged #100/, at);
        }
        const merged = /merged #100/.test(outcome);
        assert.equal(merges(hub), merged ? 1 : 0, at);
        if (!job.outcome) assert.equal(hasMerged(hub.job()), merged, at);
        assert.equal(new Set([...hub.heads.values()].map(({ branch }) => branch)).size, hub.heads.size ? 1 : 0, at);
        assert.equal([...hub.comments.values()].filter(({ issue }) => issue === 1).length, 1, at);
        const texts = [...hub.comments.values()].map(({ text }) => text);
        assert.ok(!texts.some((text) => /earlier (check|build|review)/i.test(text)), at);
        // A run that 0.14.1 had dispatched isn't dispatched again.
        const started = new Set(state.watches.flatMap(([id, watch]) =>
          watch.claimed || Object.values(job.attempts).some((attempt) => attempt.id === id && attempt.sent) ? [id] : []));
        assert.ok(!hub.runs.some(({ id }) => started.has(id)), at);
        if (scenario === "merged" && !job.outcome) {
          const remaining = job.workflow.nodes.filter(({ id }) => !job.results[id] && !started.has(job.attempts[id]?.id));
          const expected = remaining.flatMap(({ id, check }) => check && !job.results[id] ? [`${id} check`, id] : [id]);
          assert.deepEqual(hub.names().sort(), expected.sort(), at);
        }
      }
    }
  });
}

test("the builder gets the findings that 0.14.1 saved, and the repairs before the upgrade count", async () => {
  const state = checkpoints("repaired").find(({ job }) => job.repairs === 2 && job.attempts.build && !job.attempts.build.sent)!;
  const hub = upgraded(state, state);
  hub.work = (run) => run.job!.edit
    ? { verdict: "approved", files: [{ path: "README.md", mode: "100644", content: run.id }] }
    : run.job!.command ? { command: { code: 0, stdout: '[{"name":"live","status":"passed"}]', stderr: "" } } : { verdict: "fix", summary: "No." };
  await hub.settle();
  const builds = hub.runs.filter(({ job }) => job!.edit);
  assert.equal(builds[0].job!.context!.findings, state.job.findings);
  assert.equal(builds[0].job!.candidate!.head, state.job.candidate!.head);
  assert.equal(builds.length, 2);
  assert.match(hub.outcome()!, /The repair limit was reached/);
});

test("the saved findings stay complete when another reviewer than the first wrote them", async () => {
  const state = checkpoints("repaired").find(({ job }) => job.repairs === 2 && job.attempts.build && !job.attempts.build.sent)!;
  const reviewer = state.job.workflow.nodes[1].id;
  state.job.findings = `sign: The ${reviewer}: column is missing.`;
  const hub = upgraded(state, state);
  await hub.settle();
  const { findings } = hub.runs.find(({ job }) => job!.edit)!.job!.context!;
  assert.ok((findings as string).includes(state.job.findings), findings as string);
});

test("a build that fails after the upgrade doesn't post results for the earlier rounds", async () => {
  const state = checkpoints("repaired").find(({ job }) => job.repairs === 2 && job.attempts.build && !job.attempts.build.sent)!;
  const hub = upgraded(state, state);
  const earlier = hub.comments.size;
  hub.work = () => ({ verdict: "blocked", summary: "I can't fix it." });
  await hub.settle();
  const posted = [...hub.comments.values()].slice(earlier).filter(({ issue }) => issue === state.job.candidate!.pull);
  assert.equal(posted.length, 1);
  assert.match(posted[0].text, /I can't fix it/);
  assert.doesNotMatch(posted[0].text, /####|An earlier/);
});

test("failed tests and invalid results of an old runner's check don't approve the commit", async () => {
  const state = checkpoints("merged").find(({ job, watches }) =>
    job.attempts.test && watches.some(([id, watch]) => id === job.attempts.test.id && watch.claimed && !watch.end))!;
  for (const [tests, finding] of [[[{ name: "live", status: "failed" }], /live failed/], [undefined, /Check command failed/]] as const) {
    const hub = upgraded(state, state);
    signalJob(hub.watches.get(state.job.attempts.test.id)!, { kind: "finish", text: "", report: {
      commit: state.job.candidate!.head, job: { verdict: "approved", summary: "Fine.", tests } as any,
    } }, hub.now);
    reportOld(hub, state);
    await hub.settle();
    assert.match(hub.runs.find(({ job }) => job!.edit)!.job!.context!.findings as string, finding);
    assert.match(hub.outcome()!, /merged/);
  }
});

test("a lost run from 0.14.1 is replaced, and the queued jobs behind it run in order", async () => {
  const states = checkpoints("merged");
  const state = states.find(({ job }) => job.attempts.build?.sent)!;
  const hub = upgraded(state, state);
  for (const number of [2, 3]) {
    const { job } = structuredClone(states[0]);
    hub.saved.push(JSON.stringify(upgradeJob({ ...job, issue: { ...job.issue, number }, branch: `factory/job-${number}` }, hub.now)));
  }
  await hub.settle();
  assert.equal(hub.outcome(), undefined);
  assert.deepEqual([1, 2].map((index) => hub.job(index).steps.map(({ kind, outcome }) => [kind, outcome])), [[["lock", undefined]], [["lock", undefined]]]);
  hub.now += 60 * 60_000;
  await hub.settle();
  for (const index of [0, 1, 2]) assert.match(hub.outcome(index)!, /merged/);
  assert.deepEqual([...new Set(hub.runs.map(({ job }) => job!.issue.number))], [1, 2, 3]);
  assert.equal(merges(hub), 3);
});

test("no other job takes the running job's turn while its first replay fails", async () => {
  const states = checkpoints("merged");
  const state = states.find(({ job }) => job.attempts.build?.sent)!;
  const hub = upgraded(state, state);
  const { job } = states[0];
  hub.saved.push(JSON.stringify(upgradeJob({ ...job, issue: { ...job.issue, number: 2 }, branch: "factory/job-2" }, hub.now)));
  let failures = 3;
  hub.replayError = (issue) => issue === 1 && failures-- > 0 ? new Error("offline") : undefined;
  for (let i = 0; i < 4; i++) {
    await hub.settle();
    assert.deepEqual(hub.job(1).steps.map(({ kind, outcome }) => [kind, outcome]), [["lock", undefined]]);
    hub.now += 60_000;
  }
  reportOld(hub, state);
  await hub.settle();
  for (const index of [0, 1]) assert.match(hub.outcome(index)!, /merged/);
});

test("a job that the queue of 0.14.1 saved for the new router keeps its program", async () => {
  const { job: old } = checkpoints("merged")[0];
  const { workflow, attempts, results, repairs, ...request } = old;
  const program = { main: "main.js", modules: {} };
  const read = await readOldJob({ ...request, container: { id: "dev" }, secrets: ["TOKEN"], program, attempts, results, repairs } as never, async () => assert.fail());
  assert.equal(read.program, program);
  const { job } = read;
  assert.deepEqual([job.branch, job.container, job.secrets, job.steps, job.outcome], [old.branch, { id: "dev" }, ["TOKEN"], [], undefined]);
  assert.ok(!("program" in job) && !("attempts" in job));
});

test("a pull request that can't get the old review's comments doesn't stop the job", async () => {
  const state = checkpoints("repaired").find(({ job }) => job.history)!;
  const hub = upgraded(state, state);
  hub.answer = (action) => {
    if (action.kind === "notice" && action.marker.includes(":review:")) throw new Error("locked");
    return undefined;
  };
  for (let i = 0; i < 4; i++) {
    await hub.settle();
    hub.now += 60_000;
  }
  assert.match(hub.outcome()!, /merged/);
});
