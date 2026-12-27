import assert from "node:assert/strict";
import { test } from "node:test";
import * as github from "@notation/factory-github";
import * as claude from "@notation/factory-claude";
import { collectOutpost } from "../deployer/collect.ts";
import { Container } from "./container.ts";
import { Job, type JobOptions } from "./job.ts";

const collect = (workflow: (node: Parameters<JobOptions["workflow"]>[0], agent: claude.Agent) => ReturnType<JobOptions["workflow"]>, labels = ["resource"], actions?: ("opened" | "labeled" | "edited")[], maxParallel?: number) =>
  collectOutpost(async () => {
    const channel = github.Connection.get("gh").channel({ id: "issues" });
    const agent = new claude.Agent("coder", { model: "claude-opus-5-5" });
    new Job("resource", {
      event: channel.issue({ labels, actions, from: github.collaborators() }),
      container: new Container("dev", { runtimes: [claude.runtime] }),
      workflow: (node) => workflow(node, agent),
      maxParallel,
    });
  });

test("a job contributes its graph, including parallel checks and the sign-off", async () => {
  const { jobs } = await collect((node, agent) => {
    const build = node("build", { agent, secrets: ["TOKEN"] });
    const review = node("review", [build], { agent });
    const test = node("test", [build], { agent, check: "test.sh" });
    return node("sign", [review, test], { agent });
  });
  assert.deepEqual(jobs?.resource.nodes.map(({ id, needs }) => [id, needs]), [
    ["build", []], ["review", ["build"]], ["test", ["build"]], ["sign", ["review", "test"]],
  ]);
  assert.deepEqual(jobs?.resource.match.actions, ["opened", "labeled"]);
  assert.deepEqual(jobs?.resource.nodes[0].secrets, ["TOKEN"]);
});

test("a job rejects ambiguous or incomplete workflows", async () => {
  await assert.rejects(collect((node, agent) => node("root", { agent }), []), /labels/);
  await assert.rejects(collect((node, agent) => node("root", { agent })), /sign-off/);
  await assert.rejects(collect((node, agent) => node("root", [{ id: "root" }], { agent })), /earlier/);
  await assert.rejects(collect((node, agent) => node("root", [node("root", { agent })], { agent })), /repeated/);
  await assert.rejects(collect((node, agent) => {
    const root = node("root", { agent });
    node("ignored", [root], { agent });
    return node("end", [root], { agent });
  }), /sign-off/);
});

test("a job respects an explicit label action and rejects edits", async () => {
  const { jobs } = await collect((node, agent) => node("sign", [node("build", { agent })], { agent }), ["resource"], ["labeled"]);
  assert.deepEqual(jobs?.resource.match.actions, ["labeled"]);
  await assert.rejects(collect((node, agent) => node("build", { agent }), ["resource"], ["edited"]), /only opened and labeled/);
});

test("a job runs one issue at a time unless it sets a valid limit", async () => {
  const limited = (maxParallel?: number) =>
    collect((node, agent) => node("sign", [node("build", { agent })], { agent }), undefined, undefined, maxParallel);
  assert.equal((await limited()).jobs?.resource.maxParallel, undefined);
  assert.equal((await limited(3)).jobs?.resource.maxParallel, 3);
  for (const invalid of [0, 1.5, 11]) await assert.rejects(limited(invalid), /maxParallel from 1 to 10/);
});
