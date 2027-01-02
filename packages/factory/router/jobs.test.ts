import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow } from "../contracts/job.ts";
import type { JobWatch } from "./jobs.ts";
import { jobConfig, signalJob } from "./jobs.ts";
import { LOST_AFTER_MS, verifyTokenTicket } from "./run.ts";
import { agent, approve, container, JobHub } from "./test/job-hub.ts";

const builder = agent("builder");
const reviewer = agent("reviewer");

const ship: Workflow = async ({ edit, exec, review, publish, merge }) => {
  const pull = await publish(await edit(builder));
  const [tests, verdict] = await Promise.all([exec("pnpm test", { at: pull, secrets: ["TOKEN"] }), review(reviewer, { at: pull })]);
  if (tests.code !== 0 || verdict.verdict !== "approved") throw new Error("The change was rejected.");
  return await merge(pull, [tests, verdict]) ? `It merged #${pull.number}.` : "The default branch moved.";
};

const run = async (workflow: Workflow, setup?: (hub: JobHub) => void) => {
  const hub = new JobHub(workflow);
  setup?.(hub);
  hub.enqueue();
  await hub.settle();
  return hub;
};

test("a workflow mixes agents, commands and the hub's steps, and merges the commit that they approved", async () => {
  const hub = await run(ship);
  assert.deepEqual(hub.names(), ["builder", "exec", "reviewer"]);
  const [build, tests, review] = hub.runs;
  assert.deepEqual([build.job!.edit, build.job!.base.sha, build.job!.candidate], [true, "base-0", undefined]);
  const head = hub.main.at(-1);
  assert.equal(tests.job!.candidate!.head, head);
  assert.deepEqual([tests.job!.command!.script, tests.job!.secrets, tests.runtimes], ["pnpm test", ["TOKEN"], []]);
  assert.deepEqual([review.job!.candidate!.head, review.job!.verdicts, review.job!.secrets], [head, ["approved", "fix"], []]);
  for (const { tokens } of hub.runs) assert.deepEqual(tokens, []);
  assert.equal(hub.outcome(), "Job **change** finished. It merged #100.");
  assert.deepEqual(hub.actions.map(({ kind }) => kind), ["base", "publish", "merge", "notice"]);
});

test("the hub saves each attempt before it dispatches it, and forgets the files that it published", async () => {
  const hub = new JobHub(ship);
  hub.enqueue();
  await hub.tick();
  await hub.tick();
  await hub.tick();
  const [step] = hub.job().steps.filter(({ kind }) => kind === "edit");
  assert.ok(step.attempt);
  assert.equal(hub.runs.length, 0);
  await hub.tick();
  assert.equal(hub.runs[0].id, step.attempt.id);
  await hub.settle();
  assert.doesNotMatch(hub.saved[0], /"content"/);
});

test("a workflow chooses its next step from an agent's own verdicts and a change's paths", async () => {
  const triage: Workflow = async ({ review, edit }) => {
    const { verdict } = await review(reviewer, { verdicts: ["small", "large"], context: { task: "Estimate the work." } });
    if (verdict === "large") return "A person has to plan this.";
    const { files } = await edit(builder);
    return `It changed ${files.join()}.`;
  };
  for (const [verdict, outcome] of [["large", /A person has to plan this/], ["small", /It changed README.md/]] as const) {
    const hub = await run(triage, (hub) => {
      hub.work = (run) => run.job!.verdicts ? { verdict } : approve(run);
    });
    assert.deepEqual(hub.runs[0].job!.context, { task: "Estimate the work." });
    assert.match(hub.outcome()!, outcome);
  }
});

test("a merge needs an approval of exactly the commit that it merges", async () => {
  const none = await run(async ({ publish, edit, merge }) => { await merge(await publish(await edit(builder)), []); });
  assert.match(none.outcome()!, /stopped on #100.*needs approvals/);
  for (const old of ["review", "exec", "checks"] as const) {
    const hub = await run(async (job) => {
      const at = await job.publish(await job.edit(builder));
      const approval = old === "review" ? await job.review(reviewer, { at }) : old === "exec" ? await job.exec("test", { at }) : await job.checks(at, ["ci"]);
      const pull = await job.publish(await job.edit(builder, { at }));
      // The commit in the value is only a copy. The hub reads its own record.
      await job.merge(pull, [{ ...approval, commit: pull.head }]);
    });
    assert.match(hub.outcome()!, /needs approvals/);
    assert.equal(hub.main.length, 1);
  }
});

test("a rejection, a failed command or unfinished checks can't approve a merge", async () => {
  const with_ = (approval: "review" | "exec" | "checks"): Workflow => async (job) => {
    const at = await job.publish(await job.edit(builder));
    const result = approval === "review" ? await job.review(reviewer, { at }) : approval === "exec" ? await job.exec("test", { at }) : await job.checks(at, ["ci"]);
    await job.merge(at, [result]);
  };
  const rejected = await run(with_("review"), (hub) => { hub.work = (run) => run.job!.edit ? approve(run) : { verdict: "fix" }; });
  const failed = await run(with_("exec"), (hub) => {
    hub.work = (run) => run.job!.edit ? approve(run) : { command: { code: 1, stdout: "", stderr: "" } };
  });
  const red = await run(with_("checks"), (hub) => {
    hub.answer = ({ kind }) => kind === "checks" ? { kind, pending: [], failed: ["ci"] } : undefined;
  });
  for (const hub of [rejected, failed, red]) {
    assert.match(hub.outcome()!, /needs approvals/);
    assert.equal(hub.main.length, 1);
  }
});

test("a merge after the default branch moved resolves to false, and merges nothing", async () => {
  const hub = await run(ship, (hub) => {
    const { work } = hub;
    hub.work = (run) => {
      if (!run.job!.edit && hub.main.length === 1) hub.main.push("other");
      return work(run);
    };
  });
  assert.match(hub.outcome()!, /The default branch moved/);
  assert.deepEqual(hub.main, ["base-0", "other"]);
});

test("a step's failure stops the job, unless the workflow catches it", async () => {
  const blocked = (hub: JobHub) => { hub.work = () => ({ verdict: "blocked", summary: "No permission." }); };
  const stopped = await run(ship, blocked);
  assert.match(stopped.outcome()!, /^Job \*\*change\*\* stopped\. builder was blocked on run .+\. No permission\.$/);
  const caught = await run(async ({ edit }) => {
    try {
      await edit(builder);
    } catch (error) {
      return `Handled: ${(error as Error).message}`;
    }
  }, blocked);
  assert.match(caught.outcome()!, /finished\. Handled: builder was blocked/);
});

test("reports for another commit, unknown verdicts and builds without files are refused", async () => {
  for (const report of [{ verdict: "approved", commit: "old" }, { verdict: "maybe" }, { verdict: "approved", files: [] }, { command: { code: 0, stdout: "", stderr: "" } }]) {
    const hub = await run(ship, (hub) => { hub.work = () => report; });
    assert.match(hub.outcome()!, /stopped\. builder (returned an invalid result|supplied no changes)/);
    assert.equal(hub.heads.size, 0);
  }
});

test("a lost attempt is replaced without repeating the steps next to it", async () => {
  const hub = await run(ship, (hub) => { hub.work = (run) => run.job!.command ? undefined : approve(run); });
  assert.deepEqual(hub.names(), ["builder", "exec", "reviewer"]);
  for (let i = 0; i < 4; i++) {
    hub.now += LOST_AFTER_MS;
    await hub.settle();
  }
  assert.deepEqual(hub.names(), ["builder", "exec", "reviewer", "exec", "exec", "exec"]);
  assert.match(hub.outcome()!, /exec exhausted its retries.*The runner stopped responding/);
});

test("duplicate handoffs and late failures cannot replace a runner's result", () => {
  const watch: JobWatch = { at: 0 };
  const finished = { kind: "finish", report: { commit: "head", job: { verdict: "approved", summary: "ok" } }, text: "" } as const;
  assert.equal(signalJob(watch, finished, 1), false);
  assert.ok(signalJob(watch, { kind: "claim" }, 1));
  assert.equal(signalJob(watch, { kind: "claim" }, 2), false);
  assert.equal(signalJob(watch, { kind: "finish", text: "handoff failed" }, 2), false);
  assert.ok(signalJob(watch, finished, 3));
  assert.equal(signalJob(watch, { kind: "lost" }, 4), false);
  assert.equal(signalJob(watch, { kind: "claim" }, 5), false);
  assert.equal(watch.end, finished);
});

test("an image build longer than the heartbeat deadline keeps the same attempt", async () => {
  const hub = await run(ship, (hub) => { hub.result = "building"; });
  const { attempt } = hub.job().steps.at(-1)!;
  hub.now += 10 * LOST_AFTER_MS;
  hub.result = "queued";
  await hub.settle();
  assert.equal(hub.runs[0].id, attempt!.id);
  assert.match(hub.outcome()!, /merged/);
});

test("a run waits for the Worker that the deploy after the hub's upgrade makes, whatever became of the build before it", async () => {
  const failure = (hub: JobHub, ms: number) => ({ state: "failure" as const, ref: "main", url: "https://build", at: new Date(hub.now + ms).toISOString() });
  const hub = await run(ship, (hub) => {
    hub.result = "outdated";
    hub.build = failure(hub, -1000);
  });
  hub.now += 60_000;
  await hub.settle();
  assert.equal(hub.outcome(), undefined);
  hub.result = "queued";
  hub.now += 60_000;
  await hub.settle();
  assert.match(hub.outcome()!, /merged/);

  const failed = await run(ship, (hub) => { hub.result = "outdated"; });
  failed.build = failure(failed, 1000);
  failed.now += 60_000;
  await failed.settle();
  assert.match(failed.outcome()!, /The build for dev failed\. https:\/\/build/);

  const never = await run(ship, (hub) => { hub.result = "outdated"; });
  never.now += 3 * 60 * 60_000;
  await never.settle();
  assert.match(never.outcome()!, /older version of Factory\. Deploy the outpost again/);
});

test("a command runs in the container as it is now, and an agent whose runtime was removed stops the job", async () => {
  const hub = await run(ship, (hub) => {
    const { work } = hub;
    hub.work = (run) => {
      hub.outpost.containers.dev.runtimes = ["codex"];
      return work(run);
    };
  });
  assert.equal(hub.runs.find(({ job }) => job!.command)!.agent.runtime, "codex");
  assert.match(hub.outcome()!, /The container dev doesn't list the runtime claude, which reviewer needs/);
});

const small = container("small", "claude");
const tools = container("tools");
const mixed: Workflow = async ({ edit, exec, review, publish, merge }) => {
  const pull = await publish(await edit(builder));
  const tests = await exec("pnpm test", { at: pull, container: tools, secrets: ["TOKEN"] });
  const verdict = await review(reviewer, { at: pull, container: small });
  await merge(pull, [tests, verdict]);
};
const withContainers = (hub: JobHub) => Object.assign(hub.outpost.containers, {
  small: { runtimes: ["claude", "codex"], policies: ["write"], files: { "~/small": "small" }, runTimeoutMs: 60_000 },
  tools: { runtimes: [], policies: ["write"], files: { "~/tools": "tools" }, runTimeoutMs: 120_000, idleTimeoutMs: 60_000 },
});

test("each step runs in the container that it names, or else in the job's", async () => {
  const hub = await run(mixed, withContainers);
  assert.match(hub.outcome()!, /finished/);
  assert.deepEqual(hub.runs.map(({ container, files, timeoutMs, agent }) => [container, files, timeoutMs, agent.runtime]), [
    ["dev", {}, undefined, "claude"],
    ["tools", { "~/tools": "tools" }, 120_000, ""],
    ["small", { "~/small": "small" }, 60_000, "claude"],
  ]);
});

test("a step's container gives it no policies, and no accounts or secrets that the step doesn't need", async () => {
  const hub = await run(mixed, withContainers);
  assert.deepEqual(hub.runs.map(({ runtimes, job, tokens, providerTokens }) => [runtimes, job!.secrets, tokens, providerTokens]), [
    [["claude"], [], [], undefined], [[], ["TOKEN"], [], undefined], [["claude"], [], [], undefined],
  ]);
  for (const { container, refresh: { ticket, signature } } of hub.runs) {
    assert.deepEqual([ticket.container, ticket.job], [container, true]);
    assert.ok(await verifyTokenTicket("root", ticket, signature));
  }
});

test("a job keeps the settings of its steps' containers from when it was queued", async () => {
  const hub = await run(mixed, (hub) => {
    withContainers(hub);
    const { work } = hub;
    hub.work = (run) => {
      hub.outpost.containers.small.files = { "~/small": "new" };
      return work(run);
    };
  });
  assert.deepEqual(hub.runs.at(-1)!.files, { "~/small": "small" });
  const { containers, container } = jobConfig(hub.outpost.jobs!.change, hub.outpost);
  assert.deepEqual([container, containers!.tools], [{ id: "dev", files: {}, runTimeoutMs: undefined, idleTimeoutMs: undefined }, { files: { "~/tools": "tools" }, runTimeoutMs: 120_000, idleTimeoutMs: 60_000 }]);
});

test("a step stops the job before it starts if its container is unknown, removed or without the agent's runtime", async () => {
  const unknown = await run(mixed);
  assert.match(unknown.outcome()!, /The outpost had no container tools when the job was queued, and exec needs it/);
  const incapable = await run(async ({ review }) => { await review(reviewer, { container: tools }); }, withContainers);
  assert.match(incapable.outcome()!, /The container tools doesn't list the runtime claude, which reviewer needs/);
  assert.equal(incapable.runs.length, 0);
  const removed = await run(mixed, (hub) => {
    withContainers(hub);
    const { work } = hub;
    hub.work = (run) => {
      delete hub.outpost.containers.tools;
      return work(run);
    };
  });
  assert.match(removed.outcome()!, /The outpost no longer has the container tools, which exec needs/);
  for (const hub of [unknown, removed]) assert.deepEqual(hub.names(), ["builder"]);
});

test("a step whose container isn't a Container doesn't run in the job's container instead", async () => {
  for (const wrong of ["small", null, { id: "small" }]) {
    const hub = await run(async ({ exec }) => { await exec("test", { container: wrong as any }); }, withContainers);
    assert.match(hub.outcome()!, /The `container` of a step must be a Container/);
    assert.equal(hub.runs.length, 0);
  }
});

test("a step waits for the build of its own container", async () => {
  const hub = new JobHub(async ({ exec }) => { await exec("test", { container: tools }); });
  withContainers(hub);
  hub.result = "building";
  hub.store.deploys!.build = async (_repo, container) => container === "tools" ? { state: "failure", ref: "main", at: "now" } : undefined;
  hub.enqueue();
  await hub.settle();
  hub.now += 60_000;
  await hub.settle();
  assert.match(hub.outcome()!, /The build for tools failed/);
});

test("a job that was queued before steps had containers goes on in its own container", async () => {
  const hub = new JobHub(ship);
  hub.enqueue();
  for (let i = 0; i < 4; i++) await hub.tick();
  const { containers, ...job } = hub.job();
  assert.ok(containers && job.steps.at(-1)!.attempt);
  hub.saved[0] = JSON.stringify(job);
  await hub.settle();
  assert.match(hub.outcome()!, /merged/);
  assert.deepEqual(hub.runs.map(({ container }) => container), ["dev", "dev", "dev"]);
});

test("a hub step that fails is tried again, then becomes the workflow's error", async () => {
  let failures = 2;
  const hub = await run(ship, (hub) => {
    hub.answer = ({ kind }) => {
      if (kind === "publish" && failures-- > 0) throw new Error("offline");
      return undefined;
    };
  });
  for (let i = 0; i < 2; i++) {
    hub.now += 60_000;
    await hub.settle();
  }
  assert.match(hub.outcome()!, /merged/);
  failures = Infinity;
  hub.enqueue();
  for (let i = 0; i < 8; i++) {
    await hub.settle();
    hub.now += 300_000;
  }
  assert.match(hub.outcome(1)!, /The step publish failed after repeated errors\. Error: offline/);
});

test("checks that never start stop the wait when the default branch moves, and time out if it doesn't", async () => {
  const wait: Workflow = async ({ publish, edit, checks }) => {
    const { pending } = await checks(await publish(await edit(builder)), ["ci"]);
    return `Still waiting for ${pending.join()}.`;
  };
  const pending = (hub: JobHub) => { hub.answer = ({ kind }) => kind === "checks" ? { kind, pending: ["ci"], failed: [] } : undefined; };
  const moved = await run(wait, pending);
  assert.equal(moved.outcome(), undefined);
  moved.main.push("other");
  moved.now += 30_000;
  await moved.settle();
  assert.match(moved.outcome()!, /Still waiting for ci/);
  const late = await run(wait, pending);
  late.now += 2 * 60 * 60_000;
  await late.settle();
  assert.match(late.outcome()!, /Timed out waiting for ci/);
});

test("removing a job or a secret stops it before it starts more work", async () => {
  for (const removed of [true, false]) {
    const hub = await run(async ({ exec }) => { await exec("test", { secrets: ["TOKEN"] }); }, (hub) => {
      if (removed) hub.outpost.jobs = {};
      else hub.outpost.jobs!.change.secrets = [];
    });
    assert.match(hub.outcome()!, /no longer (configured|grants)/);
    assert.equal(hub.runs.length, 0);
  }
});

test("a step can only ask for the secrets and agents that the job was queued with", async () => {
  const secret = await run(async ({ exec }) => { await exec("test", { secrets: ["OTHER"] }); });
  assert.match(secret.outcome()!, /Add OTHER to the secrets of job change/);
  const unknown = await run(async ({ edit }) => { await edit(agent("stranger")); });
  assert.match(unknown.outcome()!, /The outpost has no agent stranger/);
});

test("a running job keeps its agents when the outpost changes them", async () => {
  const hub = await run(ship, (hub) => { hub.outpost.agents = {}; });
  assert.match(hub.outcome()!, /merged/);
});

test("a workflow that makes other decisions when it runs again stops, instead of repeating work", async () => {
  let calls = 0;
  const hub = await run(async ({ edit, comment }) => {
    if (calls++) await comment("Again");
    await edit(builder);
  });
  assert.match(hub.outcome()!, /asked for different steps when it ran again/);
});

test("time and random numbers are the same in every replay", async () => {
  const seen: unknown[] = [];
  const hub = await run(async ({ base, comment }) => {
    await base();
    seen.push([Date.now(), new Date().getTime(), Math.random()]);
    await comment("One");
    await comment("Two");
  });
  assert.match(hub.outcome()!, /finished/);
  assert.ok(seen.length >= 3);
  for (const values of seen) assert.deepEqual(values, seen[0]);
});

test("a workflow that waits for something else, or never ends, stops with a reason", async () => {
  const other = await run(async () => { await new Promise(() => {}); });
  assert.match(other.outcome()!, /waits for something that isn't a step/);
  const endless = await run(async ({ base }) => { await Promise.all(Array.from({ length: 501 }, () => base())); });
  assert.match(endless.outcome()!, /more than 500 steps/);
  const broken = await run(async () => { (undefined as any).missing; });
  assert.match(broken.outcome()!, /stopped\. TypeError/);
});

test("jobs take turns only while they have the same lock, in the order that they asked", async () => {
  const hub = new JobHub(async ({ lock, exec, issue }) => {
    await exec("free");
    await lock("merge", async () => {
      await exec(`locked ${issue.number}`);
      if (issue.number === 2) throw new Error("Failed with the lock.");
    });
  });
  const active = () => hub.runs.filter(({ id }) => !hub.watches.get(id)?.end && hub.watches.has(id)).map(({ job }) => job!.command!.script);
  let holding = true;
  hub.work = (run) => holding ? undefined : approve(run);
  for (let i = 0; i < 3; i++) hub.enqueue();
  await hub.settle();
  assert.deepEqual(active(), ["free", "free", "free"]);
  const release = async (script: string) => {
    const run = hub.runs.find(({ id, job }) => job!.command!.script === script && !hub.watches.get(id)?.end)!;
    hub.finish(run, approve(run));
    await hub.settle();
  };
  for (let i = 0; i < 3; i++) await release("free");
  for (const number of [1, 2, 3]) {
    assert.deepEqual(active(), [`locked ${number}`]);
    await release(`locked ${number}`);
  }
  assert.match(hub.outcome(1)!, /Failed with the lock/);
  assert.match(hub.outcome(2)!, /finished/);
  holding = false;
});

test("a lock has several owners up to the lowest limit, and a later job never overtakes", async () => {
  const limits = [3, 3, 1, 3];
  const hub = new JobHub(({ lock, exec, issue }) =>
    lock("build", { limit: limits[issue.number - 1] }, async () => { await exec(`build ${issue.number}`); }));
  hub.work = () => undefined;
  for (const _ of limits) hub.enqueue();
  await hub.settle();
  const started = () => hub.runs.map(({ job }) => job!.issue.number);
  assert.deepEqual(started(), [1, 2]);
  for (const [finished, expected] of [[1, [1, 2]], [2, [1, 2, 3]], [3, [1, 2, 3, 4]]] as const) {
    const run = hub.runs.find(({ job }) => job!.issue.number === finished)!;
    hub.finish(run, approve(run));
    await hub.settle();
    assert.deepEqual(started(), expected);
  }
});

test("a job can't wait for a lock that it already has", async () => {
  const hub = await run(({ lock }) => lock("merge", () => lock("merge", async () => {})));
  assert.match(hub.outcome()!, /already has or waits for the lock merge/);
});

test("a job can open several pull requests, each on its own branch", async () => {
  const hub = await run(async ({ edit, publish }) => {
    const pulls = await Promise.all([1, 2].map(async () => publish(await edit(builder))));
    return pulls.map(({ number }) => number).join();
  });
  assert.match(hub.outcome()!, /100,101/);
});

test("a long comment spans several comments, and a retry posts only the missing ones", async () => {
  const text = `${"🍎".repeat(40_000)}\nlast line`;
  let failures = 1;
  const hub = await run(async ({ comment }) => comment(text), (hub) => {
    hub.answer = (action) => {
      if (action.kind === "notice" && action.marker.endsWith(":1") && failures-- > 0) throw new Error("offline");
      return undefined;
    };
  });
  hub.now += 60_000;
  await hub.settle();
  const posted = [...hub.comments.values()].map(({ text }) => text).slice(0, -1);
  assert.ok(posted.length > 1 && posted.every((part) => part.length <= 60_000 && Buffer.from(part).toString() === part));
  assert.equal(posted.join(""), text);
});

test("random crashes, lost runners and errors never repeat an effect or merge an unapproved commit", async (t) => {
  t.mock.method(console, "error", () => {});
  let seed = 7;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let round = 0; round < 20; round++) {
    const approved = new Set<string>();
    const hub = new JobHub(async ({ edit, review, publish, merge, base, lock }) => {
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
    });
    hub.answer = () => {
      if (random() < 0.05) throw new Error("offline");
      return undefined;
    };
    hub.work = (run) => {
      if (random() < 0.4) return undefined;
      if (run.job!.edit) return approve(run);
      const verdict = random() < 0.7 ? "approved" : "fix";
      if (verdict === "approved") approved.add(run.job!.candidate!.head);
      return { verdict };
    };
    const count = 1 + Math.floor(random() * 4);
    for (let i = 0; i < count; i++) hub.enqueue();
    for (let i = 0; i < 3000 && !hub.saved.every((_, index) => hub.outcome(index)); i++) {
      await hub.tick(() => random() < 0.15);
      for (const run of hub.runs) {
        if (hub.watches.get(run.id)?.end) continue;
        const chance = random();
        if (chance < 0.02) signalJob(hub.watches.get(run.id) ?? { at: 0 }, { kind: "lost" }, hub.now);
        else if (chance < 0.5) hub.finish(run, hub.work(run));
      }
      if (random() < 0.01) hub.main.push(`push-${i}`);
      hub.now += 20_000;
    }
    for (const [index] of hub.saved.entries()) assert.ok(hub.outcome(index), `job ${index} of round ${round} ended`);
    for (const head of hub.main.slice(1)) assert.ok(head.startsWith("push-") || approved.has(head));
    // A retry with the same date makes the same commit, so each accepted build has a single head.
    const merged = hub.main.filter((head) => hub.heads.has(head)).map((head) => hub.heads.get(head)!.branch);
    assert.equal(new Set(merged).size, merged.length);
    for (let i = 1; i < hub.main.length; i++) {
      const head = hub.heads.get(hub.main[i]);
      if (head) assert.equal(head.base, hub.main[i - 1]);
    }
  }
});

const report: Workflow = async ({ edit, publish, createIssue }) => {
  const change = await edit(builder, { notes: "What the docs don't say." });
  const pull = await publish(change);
  const { number, url } = await createIssue({ repo: "Acme/docs", title: "Facts", body: change.notes!, pull });
  return `Issue ${number} is at ${url}.`;
};
const withNotes = (hub: JobHub, notes: unknown = "A fact.") => {
  hub.work = (run) => ({ ...approve(run)!, notes }) as ReturnType<typeof approve>;
};

test("the hub creates an issue in another repo from an agent's notes, and the agent gets no token for it", async () => {
  const hub = await run(report, withNotes);
  assert.equal(hub.runs[0].job!.notes, "What the docs don't say.");
  assert.deepEqual(hub.runs[0].tokens, []);
  const [action] = hub.actions.filter((action) => action.kind === "issue");
  const { branch, steps } = hub.job();
  // The hub uses its own name of the repo.
  assert.deepEqual(action, {
    kind: "issue", to: "acme/docs", marker: `${branch}:3`, title: "Facts", text: "A fact.", issue: 1, pull: 100, since: steps[3].since,
  });
  assert.equal(hub.outcome(), "Job **change** finished. Issue 1 is at https://github.com/acme/docs/issues/1.");
});

test("only a repo that both the job and the hub name gets an issue", async () => {
  const refused = async (setup: (hub: JobHub) => void) => {
    const hub = await run(report, (hub) => { withNotes(hub); setup(hub); });
    assert.equal(hub.actions.some(({ kind }) => kind === "issue"), false);
    return hub.outcome()!;
  };
  assert.match(await refused((hub) => { delete hub.outpost.jobs!.change.issueRepos; }), /Add Acme\/docs to the issueRepos of job change/);
  assert.match(await refused((hub) => { delete hub.store.config.codeHost!.issueRepos; }), /The hub doesn't let acme\/api create issues in Acme\/docs/);
  assert.match(await refused((hub) => { hub.store.config.codeHost!.issueRepos![0].from = [{ owner: "acme", repo: "web" }]; }), /The hub doesn't let/);
});

test("notes that no step asked for are dropped, and long notes are cut", async () => {
  const unasked: Workflow = async ({ edit, review }) => String([(await edit(builder)).notes, (await review(reviewer)).notes]);
  assert.match((await run(unasked, withNotes)).outcome()!, /finished\. ,$/);
  const asked: Workflow = async ({ review }) => String((await review(reviewer, { notes: "Facts." })).notes?.length);
  assert.match((await run(asked, (hub) => withNotes(hub, "a".repeat(50_000)))).outcome()!, /finished\. 30000$/);
  assert.match((await run(asked, (hub) => withNotes(hub, 5))).outcome()!, /finished\. undefined$/);
});

test("a hub that crashes after it created an issue doesn't create another", async () => {
  const hub = new JobHub(report);
  withNotes(hub);
  hub.enqueue();
  let crashes = 0;
  for (let i = 0; i < 60; i++) {
    await hub.tick(() => hub.issues.size > 0 && crashes < 3 && ++crashes > 0);
    for (const run of hub.runs) if (!hub.watches.get(run.id)?.end) hub.finish(run, hub.work(run));
  }
  assert.equal(crashes, 3);
  assert.equal(hub.issues.size, 1);
  const markers = hub.actions.flatMap((action) => action.kind === "issue" ? [action.marker] : []);
  assert.ok(markers.length > 3);
  assert.equal(new Set(markers).size, 1);
  assert.match(hub.outcome()!, /finished/);
});
