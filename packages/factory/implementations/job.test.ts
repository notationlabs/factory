import assert from "node:assert/strict";
import { test } from "node:test";
import * as github from "@notation/factory-github";
import * as claude from "@notation/factory-claude";
import * as codex from "@notation/factory-codex";
import { collectOutpost } from "../deployer/collect.ts";
import { Container } from "./container.ts";
import { reviewedPullRequest } from "../workflows/index.ts";
import { type DurableJobOptions, Job, type JobOptions, type NodeJobOptions } from "./job.ts";

type Options = Partial<JobOptions> | Pick<NodeJobOptions, "workflow" | "requiredChecks">;

const collect = (options: (coder: claude.Agent, other: codex.Agent) => Options, event: { labels?: string[]; actions?: ("opened" | "labeled" | "edited")[] } = {}) =>
  collectOutpost(async () => {
    const channel = github.Connection.get("gh").channel({ id: "issues" });
    const coder = new claude.Agent("coder", { model: "claude-opus-5-5" });
    new Job("resource", {
      event: channel.issue({ labels: ["resource"], from: github.collaborators(), ...event }),
      container: new Container("dev", { runtimes: [claude.runtime] }),
      ...options(coder, new codex.Agent("other", {})),
    } as JobOptions);
  });
const run = async () => {};

test("a job contributes what starts it and the secrets that it can use, and keeps its workflow out of the config", async () => {
  const { jobs } = await collect(() => ({ run, secrets: ["TOKEN"] }));
  const { from, ...match } = jobs!.resource.match;
  assert.ok(from);
  assert.deepEqual({ ...jobs!.resource, match }, {
    channel: "issues", event: "issues", container: "dev", secrets: ["TOKEN"], match: { labels: ["resource"], actions: ["opened", "labeled"] },
  });
});

test("a job needs an issue selector with labels, a runtime and a run function", async () => {
  await assert.rejects(collect(() => ({ run }), { labels: [] }), /labels/);
  await assert.rejects(collect(() => ({ run }), { actions: ["edited"] }), /only opened and labeled/);
  await assert.rejects(collect(() => ({ run, container: new Container("empty", {}) })), /a container with a runtime/);
  await assert.rejects(collect(() => ({})), /needs a run function/);
  await assert.rejects(collect(() => ({ run, secrets: ["not a name"] })), /invalid secret/);
  const { jobs } = await collect(() => ({ run }), { actions: ["labeled"] });
  assert.deepEqual(jobs!.resource.match.actions, ["labeled"]);
});

test("a durable job can set how long it may work, without a maximum", async () => {
  const durable = async function* () {} as unknown as DurableJobOptions["durable"];
  const timeoutOf = async (timeout?: string) =>
    (await collect(() => ({ durable, ...(timeout !== undefined && { timeout }) }) as Partial<JobOptions>)).jobs!.resource.timeoutMs;
  assert.equal(await timeoutOf("100h"), 100 * 60 * 60_000);
  assert.equal(await timeoutOf(), undefined);
  await assert.rejects(timeoutOf("2 days"), /timeout is a number of seconds, minutes or hours/);
});

test("a job names the repos that it can create issues in", async () => {
  assert.deepEqual((await collect(() => ({ run, issueRepos: ["acme/docs"] }))).jobs!.resource.issueRepos, ["acme/docs"]);
  for (const repo of ["docs", "acme/..", "acme/docs/issues", "https://github.com/acme/docs"]) {
    await assert.rejects(collect(() => ({ run, issueRepos: [repo] })), /owner\/name/);
  }
});

test("a job contributes the events that pause and resume it, from any channel", async () => {
  const from = github.collaborators();
  const declare = (events: (channel: github.Channel) => object) => collectOutpost(async () => {
    const channel = github.Connection.get("gh").channel({ id: "issues" });
    new Job("resource", {
      event: channel.issue({ labels: ["resource"], from }), container: new Container("dev", { runtimes: [claude.runtime] }), run, ...events(channel),
    });
  });
  const { jobs } = await declare((channel) => ({
    pause: channel.issue({ labels: ["paused"], from }),
    resume: channel.issueComment({ mention: "/resume", from }),
  }));
  assert.deepEqual(jobs!.resource.pause, { channel: "issues", event: "issues", match: { labels: ["paused"], from, actions: ["opened", "labeled"] } });
  assert.deepEqual([jobs!.resource.resume!.event, (jobs!.resource.resume!.match as any).mention], ["issue_comment", "/resume"]);
  await assert.rejects(declare((channel) => ({ resume: channel.issue({ labels: ["paused"], from }) })), /actions for resume/);
});

test("a job declared with nodes, as before 0.15, has its nodes' secrets and still checks their runtimes", async () => {
  const { jobs } = await collect((agent) => ({
    requiredChecks: ["ci"],
    workflow: (node) => {
      const build = node("build", { agent, secrets: ["TOKEN"] });
      return node("review", [build], { agent, check: "test.sh", secrets: ["TOKEN", "OTHER"] });
    },
  }));
  assert.deepEqual(jobs!.resource.secrets, ["TOKEN", "OTHER"]);
  // A hub from version 0.14 still reads these while it's being upgraded.
  assert.deepEqual(jobs!.resource.requiredChecks, ["ci"]);
  assert.deepEqual(jobs!.resource.nodes, [
    { id: "build", agent: "coder", needs: [], secrets: ["TOKEN"] },
    { id: "review", agent: "coder", needs: ["build"], secrets: ["TOKEN", "OTHER"], check: "test.sh" },
  ]);
  await assert.rejects(collect((_, agent) => ({ workflow: (node) => node("review", [node("build", { agent })], { agent }) })), /needs runtime codex/);
  await assert.rejects(collect((agent) => ({ workflow: (node) => node("root", { agent }) })), /sign-off/);
});

test("a deploy fails if nodes that name containers can't run in them, or a check's container has no check", async () => {
  type Declare = Parameters<typeof reviewedPullRequest>[0]["workflow"];
  const declare = (workflow: (agents: { coder: claude.Agent; other: codex.Agent }) => Declare) =>
    collect((coder, other) => ({ run: reviewedPullRequest({ workflow: workflow({ coder, other }) }) }));
  const second = () => new Container("second", { runtimes: [codex.runtime] });

  await declare(({ coder, other }) => (node) => node("review", [node("build", { agent: coder })], {
    agent: other, container: second(), check: "test.sh", checkContainer: new Container("tools", {}),
  }));
  await assert.rejects(declare(({ coder }) => (node) => node("review", [node("build", { agent: coder })], { agent: coder, container: second() })),
    /Node review needs runtime claude in container second/);
  await assert.rejects(declare(({ coder, other }) => (node) => node("review", [node("build", { agent: coder })], { agent: other, check: "test.sh", checkContainer: second() })),
    /Job resource needs runtime codex in container dev for node review/);
  // Factory 0.22 deployed this config, so the hub must still evaluate it.
  await declare(({ coder, other }) => (node) => node("review", [node("build", { agent: coder })], { agent: other }));
  for (const wrong of ["dev", null, { runtimes: [claude.runtime] }] as any[]) {
    for (const options of [{ container: wrong }, { check: "test.sh", checkContainer: wrong }]) {
      await assert.rejects(declare(({ coder }) => (node) => node("review", [node("build", { agent: coder })], { agent: coder, ...options })),
        /Node review needs a Container/);
    }
  }
  await assert.rejects(declare(({ coder }) => (node) => node("review", [node("build", { agent: coder })], { agent: coder, checkContainer: second() })),
    /Node review has a checkContainer but no check/);
});
