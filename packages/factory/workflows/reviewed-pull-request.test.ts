import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobResponse } from "../router/jobs.ts";
import { agent, approve, container, JobHub, type Work } from "../router/test/job-hub.ts";
import { reviewedPullRequest } from "./index.ts";

const workflow = (requiredChecks: string[] = ["ci"], maxParallel?: number) => reviewedPullRequest({
  requiredChecks, maxParallel,
  workflow: (node) => {
    const build = node("build", { agent: agent("builder"), secrets: ["TOKEN"] });
    const review = node("review", [build], { agent: agent("reviewer") });
    const check = node("test", [build], { agent: agent("tester"), check: "run-tests", secrets: ["TOKEN"] });
    return node("sign", [review, check], { agent: agent("lead") });
  },
});

const run = async (setup?: (hub: JobHub) => void, requiredChecks?: string[]) => {
  const hub = new JobHub(workflow(requiredChecks));
  setup?.(hub);
  hub.enqueue();
  await hub.settle();
  return hub;
};

/** Does `work` the first time that the step `name` runs, and approves everything else. */
const once = (name: string, work: ReturnType<Work>): Work => {
  let done = false;
  return (run) => {
    if (run.job!.name !== name || done) return approve(run);
    done = true;
    return work;
  };
};
const tests = (...statuses: string[]) => ({ command: { code: 0, stderr: "", stdout: JSON.stringify(statuses.map((status, i) => ({ name: `test ${i}`, status }))) } });
const threads = (hub: JobHub, issue: number) => [...hub.comments.values()].filter((c) => c.issue === issue).map(({ text }) => text);

test("the agents run in the order of their dependencies, and the merge has every approval", async () => {
  const hub = await run();
  assert.deepEqual(hub.names(), ["build", "review", "test check", "test", "sign"]);
  const [build, review, check, tester, sign] = hub.runs.map(({ job }) => job!);
  assert.deepEqual([build.secrets, review.secrets, check.secrets, tester.secrets], [["TOKEN"], [], ["TOKEN"], ["TOKEN"]]);
  assert.deepEqual(tester.context!.tests, [{ name: "live", status: "passed" }]);
  assert.deepEqual(sign.context!.passedChecks, ["ci"]);
  assert.deepEqual(Object.keys(sign.context!.results as object), ["build", "review", "test"]);
  assert.match(hub.outcome()!, new RegExp(`finished\\. It merged #100 at ${hub.main.at(-1)}\\.$`));
  assert.deepEqual(hub.actions.map(({ kind }) => kind), ["base", "publish", "base", "checks", "checks", "merge", "notice", "notice"]);
  assert.match(threads(hub, 100)[0], /#### review \(approved\)[^]*- passed — live[^]*- passed — ci/);
});

test("a node's container runs its agent and its check, unless the check has its own", async () => {
  const small = container("small", "claude");
  const tools = container("tools");
  const hub = new JobHub(reviewedPullRequest({
    workflow: (node) => {
      const build = node("build", { agent: agent("builder"), container: container("large", "claude") });
      const review = node("review", [build], { agent: agent("reviewer"), container: small, check: "lint" });
      const live = node("live", [build], { agent: agent("tester"), container: small, check: "live", checkContainer: tools });
      const smoke = node("smoke", [build], { agent: agent("tester"), check: "smoke", checkContainer: tools });
      return node("sign", [review, live, smoke], { agent: agent("lead") });
    },
  }));
  for (const id of ["large", "small"]) hub.outpost.containers[id] = { ...hub.outpost.containers.dev };
  hub.outpost.containers.tools = { runtimes: [], policies: [], files: {} };
  hub.enqueue();
  await hub.settle();
  assert.match(hub.outcome()!, /merged/);
  assert.deepEqual(Object.fromEntries(hub.runs.map(({ job, container }) => [job!.name, container])), {
    build: "large", "review check": "small", review: "small", "live check": "tools", live: "small", "smoke check": "tools", smoke: "dev", sign: "dev",
  });
});

test("the builder gets the findings of every review of the round, and the new commit is reviewed again", async () => {
  const hub = await run((hub) => {
    const review = once("review", { verdict: "fix", summary: "missing docs" });
    const check = once("test check", tests("passed", "skipped"));
    hub.work = (run) => run.job!.name === "review" ? review(run) : check(run);
  });
  assert.deepEqual(hub.names(), ["build", "review", "test check", "test", "build", "review", "test check", "test", "sign"]);
  const repair = hub.runs[4].job!;
  assert.equal(repair.candidate!.pull, 100);
  assert.match(repair.context!.findings as string, /review: missing docs\ntest: test 1 skipped\. ok/);
  assert.match(threads(hub, 100)[0], /The builder will repair these findings[^]*missing docs[^]*- skipped — test 1/);
  assert.match(hub.outcome()!, /merged/);
});

test("a check without valid results from a successful command vetoes the agent's approval", async () => {
  const command = (code: number | null, stdout: string) => ({ command: { code, stdout, stderr: "" } });
  for (const [result, finding] of [
    [command(0, "not JSON"), "Check command failed"], [command(0, "[]"), "Check command failed"],
    [command(1, '[{"name":"a","status":"passed"}]'), "Check command failed"], [command(null, ""), "Check timed out failed"],
    [tests("failed"), "test 0 failed"],
  ] as const) {
    const hub = await run((hub) => { hub.work = once("test check", result); });
    assert.ok((hub.runs.filter(({ job }) => job!.name === "build")[1].job!.context!.findings as string).includes(finding));
  }
});

test("the job stops after three repairs", async () => {
  const hub = await run((hub) => { hub.work = (run) => run.job!.name === "review" ? { verdict: "fix", summary: "Still wrong." } : approve(run); });
  assert.equal(hub.names().filter((name) => name === "build").length, 4);
  assert.match(hub.outcome()!, /stopped on #100\. The repair limit was reached\. review: Still wrong/);
  assert.equal(hub.main.length, 1);
});

test("failed CI goes to the builder before the sign-off", async () => {
  let red = true;
  const hub = await run((hub) => {
    hub.answer = ({ kind }) => {
      if (kind !== "checks" || !red) return undefined;
      red = false;
      return { kind, pending: [], failed: ["ci"] };
    };
  });
  assert.deepEqual(hub.names(), ["build", "review", "test check", "test", "build", "review", "test check", "test", "sign"]);
  assert.match(hub.runs[4].job!.context!.findings as string, /GitHub Actions failed on .*Fix ci\./);
});

test("a moved default branch is integrated and reviewed again without using up a repair, up to ten times", async () => {
  let pushes = 1;
  const push = (hub: JobHub): Work => (run) => {
    if (run.job!.name === "sign" && pushes-- > 0) hub.main.push(`push-${hub.main.length}`);
    return approve(run);
  };
  const hub = await run((hub) => { hub.work = push(hub); }, []);
  const update = hub.runs.filter(({ job }) => job!.name === "build")[1].job!;
  assert.deepEqual([update.base.sha, update.candidate!.base], ["push-1", "base-0"]);
  assert.match(update.context!.findings as string, /Integrate the new base/);
  assert.equal(hub.names().filter((name) => name === "sign").length, 2);
  assert.match(hub.outcome()!, /merged/);
  pushes = Infinity;
  const busy = await run((hub) => { hub.work = push(hub); }, []);
  assert.match(busy.outcome()!, /The default branch kept moving after ten updates/);
});

test("a renamed default branch stops the job, also while CI is pending", async () => {
  let renamed = false;
  const hub = await run((hub) => {
    hub.answer = ({ kind }) => {
      if (kind === "checks") {
        renamed = true;
        return { kind, pending: ["ci"], failed: [] };
      }
      return kind === "base" && renamed ? { kind, base: { branch: "trunk", sha: hub.main.at(-1)! } } : undefined;
    };
  });
  assert.match(hub.outcome()!, /The default branch changed\./);
  assert.equal(hub.names().filter((name) => name === "review").length, 1);
});

test("a blocked agent stops the job, and its reason is on the pull request and the issue", async () => {
  const hub = await run((hub) => { hub.work = once("review", { verdict: "blocked", summary: "No permission." }); });
  assert.match(hub.outcome()!, /stopped on #100\. review was blocked on run .+\. No permission\./);
  assert.match(threads(hub, 100)[0], /review was blocked/);
});

test("a pull request that can't get comments doesn't stop the job", async () => {
  const hub = await run((hub) => {
    hub.answer = (action) => {
      if (action.kind === "notice" && action.pullRequest) throw new Error("locked");
      return undefined;
    };
  });
  for (let i = 0; i < 6; i++) {
    hub.now += 300_000;
    await hub.settle();
  }
  assert.match(hub.outcome()!, /merged.*could not post every review/);
});

test("several jobs build at the same time, and each integrates the merge before it and is reviewed once", async () => {
  const hub = new JobHub(workflow([], 2));
  let holding = true;
  hub.work = (run) => holding ? undefined : approve(run);
  for (let i = 0; i < 3; i++) hub.enqueue();
  await hub.settle();
  assert.deepEqual(hub.runs.map(({ job }) => [job!.name, job!.issue.number, job!.base.sha]), [["build", 1, "base-0"], ["build", 2, "base-0"]]);
  holding = false;
  await hub.settle();
  assert.deepEqual(hub.names(0), ["build", "review", "test check", "test", "sign"]);
  for (const index of [1, 2]) assert.match(hub.outcome(index)!, /merged/);
  assert.deepEqual(hub.names(1), ["build", "build", "review", "test check", "test", "sign"]);
  const [, update, review] = hub.runs.filter(({ job }) => job!.issue.number === 2).map(({ job }) => job!);
  assert.equal(update.base.sha, hub.main[1]);
  assert.match(update.context!.findings as string, /Integrate the new base/);
  assert.equal(review.base.sha, hub.main[1]);
  // Reviews, tests and sign-offs of different jobs never overlap.
  const reviewed = hub.runs.filter(({ job }) => !job!.edit).map(({ job }) => job!.issue.number);
  assert.deepEqual(reviewed, [...reviewed].sort());
  assert.equal(threads(hub, 101).length, 1);
});

test("a build that fails lets the next job start", async () => {
  const hub = new JobHub(workflow([], 2));
  hub.work = (run) => run.job!.issue.number === 1 ? { verdict: "blocked", summary: "Unclear." } : run.job!.issue.number === 2 ? undefined : approve(run);
  for (let i = 0; i < 3; i++) hub.enqueue();
  await hub.settle();
  assert.match(hub.outcome(0)!, /blocked/);
  assert.equal(hub.outcome(1), undefined);
  assert.match(hub.outcome(2)!, /merged/);
});

test("jobs run one at a time unless the workflow sets maxParallel", async () => {
  const hub = new JobHub(workflow());
  hub.enqueue();
  hub.enqueue();
  await hub.settle();
  assert.deepEqual(hub.runs.map(({ job }) => job!.issue.number), [1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
  assert.equal(hub.runs[5].job!.base.sha, hub.runs[4].job!.candidate!.head);
});

test("ambiguous or incomplete workflows are rejected", () => {
  const declare = (workflow: Parameters<typeof reviewedPullRequest>[0]["workflow"], requiredChecks?: string[]) => () =>
    reviewedPullRequest({ workflow, requiredChecks });
  const options = { agent: agent("a") };
  assert.throws(declare((node) => node("root", options)), /sign-off/);
  assert.throws(declare((node) => node("root", [{ id: "root" }], options)), /earlier/);
  assert.throws(declare((node) => node("root", [node("root", options)], options)), /repeated/);
  assert.throws(declare((node) => node("b", { ...options, check: "test" })), /check/);
  assert.throws(declare((node) => {
    const root = node("root", options);
    node("ignored", [root], options);
    return node("end", [root], options);
  }), /sign-off/);
  assert.throws(declare((node) => node("end", [node("root", options)], options), ["ci", "ci"]), /distinct/);
  for (const maxParallel of [0, 1.5, 11]) assert.throws(() => workflow([], maxParallel), /maxParallel/);
});

const followUp = { repo: "acme/docs", title: "Facts", notes: "What the docs don't say." };
const withFollowUp = async (work: Work, setup?: (hub: JobHub) => void) => {
  const hub = new JobHub(reviewedPullRequest({
    followUp,
    workflow: (node) => node("review", [node("build", { agent: agent("builder") })], { agent: agent("reviewer") }),
  }));
  hub.work = work;
  setup?.(hub);
  hub.enqueue();
  await hub.settle();
  return hub;
};
const noting = (...notes: (string | undefined)[]): Work => (run) =>
  run.job!.edit ? { ...approve(run)!, notes: notes.shift() } as ReturnType<Work> : approve(run);

test("the builder's notes become an issue after the merge, when the job has no locks", async () => {
  const hub = await withFollowUp(noting("A fact."));
  assert.deepEqual([...hub.issues.values()], [{ to: "acme/docs", text: "A fact." }]);
  assert.equal((hub.runs[1].job!.context!.results as any).build.notes, "A fact.");
  assert.match(hub.outcome()!, /It merged #100 at .*\. It created https:\/\/github.com\/acme\/docs\/issues\/1\.$/);
  const kinds = hub.job().steps.map(({ kind }) => kind);
  assert.ok(kinds.lastIndexOf("unlock") < kinds.indexOf("issue"));
  const [action] = hub.actions.filter((action) => action.kind === "issue");
  assert.deepEqual([action.title, action.pull], ["Facts (acme/api#100)", 100]);
  // The notes are only for the issue.
  assert.ok(threads(hub, 100).every((text) => !text.includes("A fact.")));
});

test("there's no issue without notes", async () => {
  for (const notes of ["", "  ", undefined]) {
    const hub = await withFollowUp(noting(notes));
    assert.equal(hub.issues.size, 0);
    assert.match(hub.outcome()!, /It merged #100 at \S+\.$/);
  }
});

test("a repair gets the earlier notes, and replaces them only if it answers", async () => {
  for (const [second, expected] of [[undefined, ["First."]], ["Second.", ["Second."]], ["", []]] as const) {
    const review = once("review", { verdict: "fix", summary: "missing tests" });
    const build = noting("First.", second);
    const hub = await withFollowUp((run) => run.job!.edit ? build(run) : review(run));
    const repair = hub.runs.filter(({ job }) => job!.edit)[1].job!;
    assert.equal(repair.context!.notes, "First.");
    assert.match(repair.notes!, /What the docs don't say\.[^]*replace them/);
    assert.deepEqual([...hub.issues.values()].map(({ text }) => text), expected);
  }
});

test("an issue that can't be created leaves the merge as it is, and the notes go on the job's issue", async () => {
  for (const answer of [
    (): JobResponse => ({ kind: "blocked", reason: "The App isn't installed." }),
    (): JobResponse => { throw new Error("GitHub is down"); },
  ]) {
    const hub = new JobHub(reviewedPullRequest({
      followUp, workflow: (node) => node("review", [node("build", { agent: agent("builder") })], { agent: agent("reviewer") }),
    }));
    hub.work = noting("Ask @alice.\n```\ncode\n```");
    hub.answer = (action) => action.kind === "issue" ? answer() : undefined;
    hub.enqueue();
    for (let i = 0; i < 12; i++) {
      await hub.settle();
      hub.now += 300_000;
    }
    assert.equal(hub.main.length, 2);
    assert.match(hub.outcome()!, /finished\. It merged #100 at \S+\. Factory could not create the issue in acme\/docs\. (The App isn't installed|.*GitHub is down)/);
    assert.ok(threads(hub, 1).some((text) => text.endsWith("\n\n````markdown\nAsk @alice.\n```\ncode\n```\n````")));
  }
});
