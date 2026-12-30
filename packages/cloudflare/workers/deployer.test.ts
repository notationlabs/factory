import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { unstable_startWorker } from "wrangler";

const outpostDir = join(import.meta.dirname, "../../../examples/outpost-1/.factory");
const REPO = "djgrant/notation-factory-test-outpost-1";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;

before(async () => {
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "test/wrangler.jsonc"),
    dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
  });
  await worker.ready;
});

after(() => worker?.dispose());

const evaluate = async (files: Record<string, string>) => {
  const response = await worker.fetch("http://deployer/", {
    method: "POST",
    body: JSON.stringify({ repo: REPO, files }),
  });
  return (await response.json()) as { outpost?: any; error?: string };
};

const exampleFiles = () =>
  Object.fromEntries(
    readdirSync(outpostDir)
      .filter((file) => file.endsWith(".ts"))
      .map((file) => [file, readFileSync(join(outpostDir, file), "utf8")]),
  );

test("evaluates an outpost's config in a loaded Worker", async () => {
  const { outpost, error } = await evaluate(exampleFiles());
  assert.equal(error, undefined);
  assert.deepEqual(outpost.channels.issues, {
    provider: "github",
    connection: "gh",
    scope: REPO,
  });
  assert.deepEqual(outpost.containers.dev.runtimes, ["claude", "droid"]);
  assert.equal(outpost.agents["droid-coder"]?.runtime, "droid");
  assert.equal(outpost.triggers["droid-mention"]?.agent, "droid-coder");
  assert.equal(outpost.agents.coder.runtime, "claude");
  assert.equal(outpost.triggers.mention.event, "issue_comment");
  assert.equal(outpost.triggers.mention.agent, "coder");
});

test("resolves imports between the config's own files", async () => {
  const { outpost, error } = await evaluate({
    "infra.ts": `import { Policy } from "@notation/factory-github";\nimport { id } from "./lib/ids.ts";\nnew Policy(id, { permissions: { contents: "read" } });`,
    "lib/ids.ts": `export const id: string = "read";`,
  });
  assert.equal(error, undefined);
  assert.equal(outpost.policies.read.provider, "github");
});

test("returns the config's error", async () => {
  const { error } = await evaluate({ "infra.ts": `throw new Error("bad config");` });
  assert.match(error!, /bad config/);
});

test("gives the config no network", async () => {
  const { error } = await evaluate({
    "infra.ts": `await fetch("https://example.com");`,
  });
  assert.ok(error);
});

test("refuses a hub-only export", async () => {
  const { error } = await evaluate({
    "infra.ts": `import { RandomKey } from "@notation/factory";\nnew RandomKey("k", { config: {} });`,
  });
  assert.match(error!, /RandomKey/);
});

const branch = async (trigger: string, payload: unknown) => {
  const response = await worker.fetch("http://deployer/", {
    method: "POST",
    body: JSON.stringify({ repo: REPO, files: exampleFiles(), trigger, payload }),
  });
  return (await response.json()) as { branch?: string | null; error?: string };
};

test("calls a trigger's worktree function with the event, as often as it's asked", async () => {
  assert.deepEqual(await branch("mention", { issue: { number: 5 } }), { branch: "issue-5" });
  assert.deepEqual(await branch("mention", { issue: { number: 6 } }), { branch: "issue-6" });
});

test("a trigger the config doesn't declare is an error", async () => {
  const { error } = await branch("missing", {});
  assert.match(error!, /no trigger missing/);
});

const JOB = `
import { Container, Job } from "@notation/factory";
import { reviewedPullRequest } from "@notation/factory/workflows";
import * as claude from "@notation/factory-claude";
import * as github from "@notation/factory-github";
import { reviewers } from "./lib/reviewers.ts";

const event = github.Connection.get("gh").channel({ id: "issues" }).issue({ labels: ["build"], from: github.collaborators() });
const container = new Container("dev", { runtimes: [claude.runtime] });
const tools = new Container("tools", {});
const builder = new claude.Agent("builder", { model: "claude-opus-5-5" });

new Job("own", {
  event, container,
  run: async ({ issue, edit, exec, publish, merge, base }) => {
    if (issue.title === "network") await fetch("https://example.com");
    if (issue.title === "clock") return String(Date.now()) + " " + String(Math.random());
    const pull = await publish(await edit(builder, { at: await base() }));
    const tests = await exec("pnpm test", { at: pull, container: tools });
    return await merge(pull, [tests]) ? "Merged." : "Moved.";
  },
});
new Job("shared", { event, container, run: reviewedPullRequest({ workflow: (node) => node("review", [node("build", { agent: builder })], { agent: reviewers[0] }) }) });
`;

test("a job's workflow replays in a loaded Worker, with its imports, a fixed clock and no network", async () => {
  const files = {
    "infra.ts": JOB,
    "lib/reviewers.ts": `import * as claude from "@notation/factory-claude";\nexport const reviewers = [new claude.Agent("reviewer", { model: "claude-opus-5-5" })];`,
  };
  const replay = async (results: unknown[] = [], title = "Add it", job = "own") => {
    const response = await worker.fetch("http://deployer/", {
      method: "POST",
      body: JSON.stringify({ repo: REPO, files, replay: { job, repo: REPO, issue: { number: 1, title, body: null }, started: 1_000, results } }),
    });
    const { error, progress, outpost } = (await response.json()) as any;
    assert.equal(error, undefined);
    assert.deepEqual(Object.keys(outpost.jobs), ["own", "shared"]);
    return progress as { steps: { kind: string; args: any }[]; end?: { text?: string; error?: string } };
  };
  const values = [
    { step: 0, branch: "main", sha: "a" }, { step: 1, summary: "Done", files: ["a.ts"] }, { step: 2, number: 7, head: "b", base: "a" },
    { step: 3, commit: "b", code: 0, stdout: "", stderr: "" }, true,
  ];
  const results = values.map((value, step) => ({ step, at: 2_000 + step, value }));
  for (let done = 0; done < values.length; done++) {
    const { steps, end } = await replay(results.slice(0, done));
    assert.deepEqual(steps.map(({ kind }) => kind), ["base", "edit", "publish", "exec", "merge"].slice(0, done + 1));
    assert.equal(end, undefined);
  }
  assert.deepEqual((await replay(results)).end, { text: "Merged." });
  assert.deepEqual((await replay(results)).steps[3].args, { command: "pnpm test", name: "exec", at: 2, container: "tools" });
  assert.deepEqual((await replay(results)).steps.at(-1), { kind: "merge", args: { pull: 2, approvals: [3] } });
  const failed = await replay([results[0], { step: 1, at: 2_001, error: "builder was blocked" }]);
  assert.deepEqual(failed.end, { error: "builder was blocked" });
  assert.deepEqual((await replay([], "", "shared")).steps, [{ kind: "lock", args: { name: "jobs", limit: 1 } }]);
  assert.ok((await replay([], "network")).end!.error);
  const clock = (await replay([], "clock")).end!.text!;
  assert.match(clock, /^1000 0\./);
  assert.equal((await replay([], "clock")).end!.text, clock);
});

test("the queue retries a stopped job only for a fresh label delivery", async () => {
  const url = `http://deployer/jobs/${crypto.randomUUID()}`;
  const enqueue = async (number: number, delivery = `label-${number}`, action = "labeled") => {
    const response = await worker.fetch(url, {
      method: "POST",
      body: JSON.stringify({ repo: REPO, name: "resource", connection: "gh", issue: { number }, action, delivery }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const outcomes = async (expected: number[]) => {
    const deadline = Date.now() + 15_000;
    let notices: number[] = [];
    while (Date.now() < deadline && notices.length < expected.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      notices = await (await worker.fetch(url)).json() as number[];
    }
    assert.deepEqual(notices, expected);
  };
  assert.equal(await enqueue(1), true);
  assert.equal(await enqueue(1), false);
  assert.equal(await enqueue(2), true);
  await outcomes([1, 2]);
  assert.equal(await enqueue(1), false);
  assert.equal(await enqueue(1, "late-open", "opened"), false);
  assert.equal(await enqueue(1, "retry"), true);
  await outcomes([1, 2, 1]);
  assert.equal(await enqueue(1, "retry"), false);
  assert.equal(await enqueue(1), false);
});

test("the queue persists a large job across alarms and removes all its parts", async () => {
  const url = `http://deployer/jobs/${crypto.randomUUID()}`;
  const request = {
    repo: REPO, name: "resource", connection: "gh", issue: { number: 3 },
    action: "opened", delivery: "large", container: { files: { content: "🍎".repeat(900_000) } },
  };
  const response = await worker.fetch(url, { method: "POST", body: JSON.stringify(request) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(await response.json(), true);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const saved = await (await worker.fetch(url + "?storage")).json() as string[];
    if (!saved.some((key) => key.startsWith("pending/"))) {
      assert.deepEqual(saved.filter((key) => /^(part|program|program-use|watch)\//.test(key)), []);
      assert.deepEqual(await (await worker.fetch(url)).json(), [3]);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("The queue failed to finish the large job.");
});

test("the queue continues jobs that version 0.14.1 saved, in their order", async () => {
  const url = `http://deployer/upgraded/${crypto.randomUUID()}`;
  const nodes = [
    { id: "build", agent: "builder", needs: [], secrets: [] },
    { id: "test", agent: "tester", needs: ["build"], secrets: ["TOKEN"], check: "run-tests" },
    { id: "sign", agent: "lead", needs: ["test"], secrets: [] },
  ];
  const workflow = { channel: "issues", event: "issues", match: { labels: ["build"], from: {}, actions: ["opened"] }, container: "dev", nodes, requiredChecks: ["ci"] };
  const agents = Object.fromEntries(["builder", "tester", "lead"].map((id) => [id, { runtime: "claude" }]));
  const queued = (number: number) => ({
    repo: "acme/api", connection: "github/gh", origin: "https://router", name: "change", action: "opened", delivery: `d${number}`,
    issue: { number, title: "Test", body: "" }, agents, workflow, container: { files: {} }, branch: `factory/job-${number}`,
    attempts: {}, results: {}, repairs: 0, baseUpdates: 0, errors: 0,
  });
  const running = {
    ...queued(1), base: { branch: "main", sha: "base-0" }, candidate: { head: "head-1", pull: 101, base: "base-0" },
    results: { build: { verdict: "approved", summary: "Built." } },
    attempts: { test: { id: "old-run", since: Date.now(), sent: true, retries: 0 } },
  };
  const end = { kind: "finish", text: "", report: { commit: "head-1", job: { verdict: "approved", summary: "Tested.", tests: [{ name: "live", status: "passed" }] } } };
  const program = "export default () => ({ steps: [], end: { text: 'Kept.' } });";
  const response = await worker.fetch(url, { method: "POST", body: JSON.stringify({
    // The fourth record has a program and no nodes, as the old queue saves a job of the new router. The fifth one is broken.
    jobs: [running, queued(2), queued(3), { ...queued(4), workflow: undefined, container: { id: "dev" }, secrets: [], program: { main: "main.js", modules: { "main.js": program } } }, { ...queued(5), workflow: undefined }], watches: [["old-run", { at: Date.now(), claimed: true, end }]],
    outpost: { channels: {}, policies: {}, triggers: {}, agents, containers: { dev: { runtimes: ["claude"], files: {} } }, jobs: { change: workflow } },
  }) });
  assert.equal(response.status, 200, await response.clone().text());
  const deadline = Date.now() + 60_000;
  let state: any;
  do {
    await new Promise((resolve) => setTimeout(resolve, 200));
    state = await (await worker.fetch(url)).json();
  } while (Date.now() < deadline && state.keys.some((key: string) => key.startsWith("pending/")));
  const all = ["build", "test check", "test", "sign"];
  assert.deepEqual(state.runs, ["sign", ...all, ...all]);
  assert.deepEqual(state.log.filter(({ kind }: any) => kind === "publish").map(({ issue, base }: any) => [issue.number, base.sha]), [[2, "head-1"], [3, "head-2"]]);
  assert.deepEqual(state.log.filter(({ kind }: any) => kind === "merge").map(({ candidate }: any) => candidate.head), ["head-1", "head-2", "head-3"]);
  assert.deepEqual(state.log.filter(({ issue, kind }: any) => kind === "notice" && issue < 100).map(({ issue, marker }: any) => [issue, marker]).sort(),
    [1, 2, 3, 4, 5].map((number) => [number, `factory/job-${number}`]));
  const texts = Object.fromEntries(state.log.filter(({ issue }: any) => issue < 100).map(({ issue, text }: any) => [issue, text]));
  assert.match(texts[4], /Kept/);
  assert.match(texts[5], /Add its label again/);
  assert.deepEqual(state.keys.filter((key: string) => /^(part|program|program-use|watch|pending)\//.test(key)), []);
});
