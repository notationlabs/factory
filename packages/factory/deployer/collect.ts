import { collectResourceGraph } from "@notation/resource";
import type { Workflow } from "../contracts/job.ts";
import type { OutpostConfig } from "../contracts/outpost.ts";
import type { JobReplay } from "../lib/job-protocol.ts";
import type { Agent } from "../contracts/outpost.ts";
import { runNodes, type SavedNode } from "../workflows/reviewed-pull-request.ts";
import { replay } from "./replay.ts";

/** Runs an outpost's config with `load`, and returns the outpost config that its resources contribute. */
export const collectOutpost = async (
  load: () => Promise<unknown>,
): Promise<OutpostConfig> => {
  const graph = await collectResourceGraph(async () => {
    await load();
  });
  const store = graph.resources.find(
    (resource) => resource.type === "factory/deployer/OutpostConfig",
  );
  if (!store) throw new Error(".factory/infra.ts declares no outpost resources");
  return (await store.getParams()) as OutpostConfig;
};

/** Runs an outpost's config with `load`, and calls the worktree function of the trigger `id` with `event`. */
export const collectWorktree = async (
  load: () => Promise<unknown>,
  id: string,
  event: unknown,
): Promise<string | undefined> => {
  const graph = await collectResourceGraph(async () => {
    await load();
  });
  const trigger = graph.resourceGroups.find((group) => group.type === "factory/Trigger" && group.id === id);
  if (!trigger) throw new Error(`.factory/infra.ts declares no trigger ${id}`);
  const worktree = trigger.config.worktree as ((event: unknown) => string | undefined) | undefined;
  return worktree?.(event);
};

/** Runs an outpost's config with `load`, and replays the workflow of the job that `input` names. */
export const collectJob = (load: () => Promise<unknown>, input: JobReplay) =>
  replay(async () => {
    const graph = await collectResourceGraph(async () => {
      await load();
    });
    const job = graph.resourceGroups.find((group) => group.type === "factory/Job" && group.id === input.job);
    if (!job) throw new Error(`.factory/infra.ts declares no job ${input.job}`);
    return job.config.run as Workflow;
  }, input);

/** Replays the workflow of a job that version 0.14 saved, which had the nodes in the job's record. */
export const collectNodes = (nodes: SavedNode[], requiredChecks: string[], input: JobReplay) =>
  replay(async () => runNodes(nodes.map((node) => ({ ...node, agent: { id: node.agent } as Agent })), { requiredChecks }), input);
