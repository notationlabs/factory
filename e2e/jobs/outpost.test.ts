import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { after, test } from "node:test";
import { evaluateOutpost, jobSnapshot, type Program } from "../../packages/factory/deployer/index.ts";
import { issueTarget, type JobSettings, type JobSignal, type NewJob, type RouterStore, type Run as ContainerRun, runSignal, startRun } from "@notation/factory/router";
import { jobConfig } from "../../packages/factory/router/jobs.ts";
import { Worker } from "node:worker_threads";
import { Refusal } from "@notation/factory/jobs";
import { memoryHub, until } from "./memory-hub.ts";
import { workerHub } from "./worker-hub.ts";
import { approve } from "./world.ts";
import shipIssue from "./workflow.ts";

// The path of a job from a repo's `.factory` files and a label, up to the request to a container.

const INFRA = `
import { Container, Job } from "@notation/factory";
import * as claude from "@notation/factory-claude";
import * as github from "@notation/factory-github";
import workflow from "./workflow.ts";

const issues = github.Connection.get("gh").channel({ id: "issues" });
const from = github.user(1);
new claude.Agent("builder", { model: "claude-opus-5-6" });
new claude.Agent("reviewer", { model: "claude-opus-5-6" });
new Container("browser", { files: { "/etc/browser.json": "{}" }, runTimeout: "5m" });
new Job("feature", {
  event: issues.issue({ labels: ["feature"], from }),
  issueRepos: ["acme/docs", "acme/secret"],
  stop: issues.issue({ actions: ["labeled"], labels: ["stop"], from }),
  container: new Container("dev", { runtimes: [claude.runtime] }),
  durable: workflow,
});
`;
const files = { "infra.ts": INFRA, "workflow.ts": await readFile(resolve(import.meta.dirname, "./workflow.ts"), "utf8") };

/** Evaluates a config as the deployer does, in a thread of its own. */
const evaluate = (program: Program) => new Promise<unknown>((done, fail) => {
  const worker = new Worker(new URL("../fakes/isolate.ts", import.meta.url), { workerData: program });
  worker.once("message", (text: string) => done(JSON.parse(text)));
  worker.once("error", fail);
});
const context = { evaluate, getFiles: async () => files };
const { program, outpost } = await jobSnapshot("Acme/API", context, "feature");

const event = (delivery: string, issue: number): NewJob => ({
  delivery, action: "labeled", connection: "github/gh", origin: "https://hub.example", repo: "Acme/API", name: "feature",
  issue: { number: issue, title: `Issue ${issue}`, body: "Do it." }, ...jobConfig(outpost.jobs!.feature, outpost), program,
});

const hub = await workerHub();
after(() => hub.stop());

test("the outpost's config says that the job is durable, and what stops it", async () => {
  const { jobs } = await evaluateOutpost("Acme/API", files, context);
  assert.equal(jobs!.feature.durable, true);
  assert.deepEqual((jobs!.feature.stop!.match as { actions: string[] }).actions, ["labeled"]);
});

test("a label runs the workflow from the repo's own files, and two events for one issue start one job", async () => {
  const { world } = hub;
  const started = await Promise.all(["opened-1", "labeled-1"].map((delivery) => hub.call("acme/api", "enqueueJob", event(delivery, 1))));
  assert.deepEqual(started.sort(), [false, true]);
  await until(() => [...world.comments.values()].some(({ text }) => /It merged/.test(text)), "the merge");
  assert.equal(world.runs.filter(({ edit }) => edit).length, 1);
  const { settings } = world.runs[0] as { settings: { name: string; agents: Record<string, { runtime: string }> } };
  assert.equal(settings.name, "feature");
  assert.equal(settings.agents.builder.runtime, "claude");
  assert.ok((settings as unknown as JobSettings).containers!.browser.runTimeoutMs, "a later step can ask for this container");
  for (const { id } of world.runs) assert.match(id, /^[\w-]+$/, "a container can use the ID in a path");
  // GitHub can send both events again.
  for (const delivery of ["opened-1", "labeled-1"]) await hub.call("acme/api", "enqueueJob", event(delivery, 1));
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(world.runs.filter(({ edit }) => edit).length, 1);
});

const storeFor = (result: string, sent: ContainerRun[]) => ({
  config: { connections: { "github/gh": { channel: "CHANNEL" } }, codeHost: { provider: "github", connection: "gh", allow: [{ owner: "acme" }] } },
  channel: () => ({ token: async () => "clone-token" }),
  outpost: async () => outpost,
  rootKey: async () => "root-key",
  deployer: { run: async (run: ContainerRun) => (sent.push(run), result) },
}) as unknown as RouterStore;

test("a runner gets the commit, the agent and a signed ticket, and a command gets no account", async () => {
  const sent: ContainerRun[] = [];
  const request = {
    id: "run_0", repo: "Acme/API", issue: { number: 1, title: "Issue 1", body: null }, secrets: [], name: "builder",
    base: { branch: "main", sha: "b" }, settings: { connection: "github/gh", origin: "https://hub.example", name: "feature", agents: outpost.agents, container: { id: "dev" } },
  };
  await startRun({ ...request, agent: "builder", edit: true }, storeFor("queued", sent));
  await startRun({ ...request, name: "live", command: "npm test", env: { TITLE: "$(boo)" }, candidate: { head: "h", pull: 1, base: "b" } }, storeFor("queued", sent));
  assert.deepEqual([sent[0].runtimes, sent[0].agent.id, sent[0].job!.edit, sent[0].reply.ticket.run], [["claude"], "builder", true, "run_0"]);
  assert.deepEqual([sent[1].runtimes, sent[1].job!.command, sent[1].job!.candidate!.head], [[], { script: "npm test", env: { TITLE: "$(boo)" } }, "h"]);
  await assert.rejects(startRun({ ...request, agent: "builder" }, storeFor("building", sent)), { name: "Error", message: /did not finish building/ });
  for (const agent of ["nobody", "toString"]) await assert.rejects(startRun({ ...request, agent }, storeFor("queued", sent)), new RegExp(`has no agent ${agent}`));
});

test("a run starts only while the hub and the outpost still allow it, and its image can build", async () => {
  const request = {
    id: "run_0", repo: "Acme/API", issue: { number: 1, title: "Issue 1", body: null }, secrets: [] as string[], name: "live", command: "npm test",
    base: { branch: "main", sha: "b" }, settings: { connection: "github/gh", origin: "https://hub.example", name: "feature", agents: outpost.agents, container: { id: "dev" } },
  };
  const sent: ContainerRun[] = [];
  const store = storeFor("queued", sent);
  const refused = (message: RegExp, changes: object, work = request) => assert.rejects(startRun(work, { ...store, ...changes } as RouterStore), (error: Error) => error instanceof Refusal && message.test(error.message));
  await refused(/no longer configured/, { config: { ...store.config, codeHost: { ...store.config.codeHost!, allow: [{ owner: "other" }] } } });
  await refused(/no longer configured/, { outpost: async () => undefined });
  await refused(/no longer configured/, { outpost: async () => ({ ...outpost, jobs: {} }) });
  await refused(/no longer grants TOKEN to live/, {}, { ...request, secrets: ["TOKEN"] });
  await refused(/The build for dev failed/, { deployer: { run: async () => "building" }, deploys: { build: async () => ({ state: "failure" }) } });
  assert.equal(sent.length, 0);
});

test("a run uses the container that its step named, with the settings from when the job was queued", async () => {
  const sent: ContainerRun[] = [];
  const settings = { connection: "github/gh", origin: "https://hub.example", name: "feature", ...jobConfig(outpost.jobs!.feature, outpost) };
  const request = {
    id: "run_0", repo: "Acme/API", issue: { number: 1, title: "Issue 1", body: null }, secrets: [], name: "live", base: { branch: "main", sha: "b" }, settings,
  };
  const store = storeFor("queued", sent);
  await startRun({ ...request, command: "npm test", container: "browser" }, store);
  await startRun({ ...request, command: "npm test" }, store);
  await startRun({ ...request, command: "npm test", container: "dev" }, store);
  assert.deepEqual(sent.map(({ container, refresh }) => [container, refresh!.ticket.container]), [["browser", "browser"], ["dev", "dev"], ["dev", "dev"]]);
  assert.deepEqual([sent[0].files, sent[0].timeoutMs, sent[0].runtimes], [{ "/etc/browser.json": "{}" }, 300_000, []]);
  assert.equal(sent[0].idleTimeoutMs, 2 * 60 * 60_000);
  const refused = (message: RegExp, changes: object, hub = store) =>
    assert.rejects(startRun({ ...request, ...changes }, hub), (error: Error) => error instanceof Refusal && message.test(error.message));
  for (const container of ["nowhere", "toString"]) await refused(new RegExp(`had no container ${container}`), { command: "npm test", container });
  await refused(/browser doesn't list the runtime claude, which live needs/, { agent: "builder", container: "browser" });
  const { browser: _, ...containers } = outpost.containers;
  await refused(/has no container browser/, { command: "npm test", container: "browser" }, { ...store, outpost: async () => ({ ...outpost, containers }) } as RouterStore);
  assert.equal(sent.length, 3);
});

test("a run that failed without a result is lost, and its reason is kept", () => {
  const signal = runSignal({ kind: "finish", text: "The run failed: git fetch failed", report: { ms: 5 } });
  assert.deepEqual(signal, { kind: "lost", reason: "The run failed: git fetch failed" });
  const stopped = runSignal({ kind: "finish", text: "It had no output.", report: { timedOut: true, sessionId: "s" } });
  assert.deepEqual(stopped, { kind: "lost", reason: "It had no output.", saved: { sessionId: "s" } });
  const odd = runSignal({ kind: "finish", text: "", report: { commit: "c", job: { verdict: "approved", summary: 1 }, files: "a" } as any });
  assert.deepEqual(odd, { kind: "finish", report: { commit: "c" } });
  const command = { code: NaN, stdout: "", stderr: "" };
  assert.deepEqual(runSignal({ kind: "finish", text: "", report: { commit: 1, command } as any }), { kind: "finish", report: { commit: "", command: { ...command, code: null } } });
});

test("after a job, only a new label starts another one, and never after a merge", async () => {
  const { world } = hub;
  const built = (issue: number) => world.runs.filter((run) => run.edit && run.issue.number === issue).length;
  const label = (delivery: string, issue: number, action = "labeled") => hub.call("acme/api", "enqueueJob", { ...event(delivery, issue), action });
  assert.equal(await label("merged-again", 1), false, "issue 1 has merged");
  world.work = () => undefined;
  assert.equal(await label("first", 2), true);
  await until(() => built(2) === 1);
  assert.deepEqual(await hub.call("acme/api", "stop", "Acme/API", { issue: 2, job: "feature", by: "@alice" }).then((jobs: string[]) => jobs.length), 1);
  await until(() => [...world.comments.values()].some(({ issue, text }) => issue === 2 && /@alice stopped it/.test(text)));
  world.work = approve;
  assert.equal(await label("late", 2, "opened"), false);
  assert.equal(await label("again", 2), true);
  await until(() => [...world.comments.values()].some(({ issue, text }) => issue === 2 && /It merged/.test(text)), "the second job");
  assert.equal(built(2), 2);
  assert.equal(await label("first", 2), false, "the first job's event arrives again");
});

test("a job can create issues only where the repo's config and the hub both allow it", async () => {
  const store = { ...storeFor("queued", []), config: { codeHost: { issueRepos: [{ repo: "acme/docs", from: [{ owner: "acme" }] }, { repo: "acme/other", from: [{ owner: "acme" }] }] } } } as unknown as RouterStore;
  const target = (to: string) => issueTarget("Acme/API", { name: "feature" } as JobSettings, to, store);
  assert.equal(await target("Acme/Docs"), "acme/docs");
  await assert.rejects(target("acme/secret"), /The hub doesn't let Acme\/API create issues in acme\/secret/);
  await assert.rejects(target("acme/other"), /Add acme\/other to the issueRepos of job feature/);
});

test("a run that waits for a container stays alive, and one that can't start is sent again", async (t) => {
  let clock = 1_800_000_000_000;
  const memory = memoryHub(shipIssue, { now: () => clock });
  t.after(() => memory.stop());
  const { world } = memory;
  const send = (run: string, signal: JobSignal) => memory.signal(run, runSignal(signal, clock));
  world.work = approve;
  world.hold = true;
  await memory.start(1);
  await until(() => world.runs.length === 1);
  const first = world.runs[0].id;
  // No runner has claimed the run yet.
  for (let minute = 0; minute < 12; minute++) {
    clock += 60_000;
    assert.equal(await send(first, { kind: "heartbeat" }), true);
    await new Promise((done) => setTimeout(done, 10));
  }
  assert.equal(world.runs.length, 1);
  assert.equal(await send(first, { kind: "finish", text: "The container could not start." }), true);
  await until(() => world.runs.length === 2);
  const second = world.runs[1].id;
  assert.equal(await send(first, { kind: "claim" }), false, "the first run is over");
  assert.equal(await send(second, { kind: "claim" }), true);
  assert.equal(await send(second, { kind: "finish", text: "The handoff timed out." }), false, "the runner has the run");
  const finish: JobSignal = { kind: "finish", text: "", report: { commit: "base-0", job: { verdict: "approved", summary: "Done." }, files: [{ path: "a.ts", mode: "100644", content: "1" }] } };
  world.hold = false;
  assert.equal(await send(second, finish), true);
  assert.equal(await send(second, finish), true, "a runner that didn't get the answer sends its report again");
  assert.match(await memory.outcome(1), /It merged/);
});

test("an ID that could change a path starts nothing", async (t) => {
  const memory = memoryHub(shipIssue);
  t.after(() => memory.stop());
  for (const id of ["../job-2/x", "a/b", "-->", "", "x".repeat(65)]) {
    await memory.request("job-1", { id, workflowId: "github.comment", params: { text: "Hi" } });
  }
  assert.equal((await memory.sdk.runtime.executions.list()).executions.length, 0);
});

test("a job whose start failed doesn't hold up the next label", async () => {
  await hub.call("acme/api", "addFault", "acme/api install before");
  await assert.rejects(hub.call("acme/api", "enqueueJob", event("broken", 3)));
  assert.equal(await hub.call("acme/api", "enqueueJob", event("next", 3)), true);
  await until(() => [...hub.world.comments.values()].some(({ issue, text }) => issue === 3 && /It merged/.test(text)), "the merge");
});
