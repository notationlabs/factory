import { createTestSdk } from "@notation/durable/testing";
import type { PauseRequest } from "@notation/factory/router";
import { finishJob, hubWorkflows, pauseJobs, type Ports, publicWorkflows, signalRun, stopJobs, takeRequest } from "@notation/factory/jobs";
import { instanceWorkflows, saveAnswer } from "@notation/factory/jobs";
import { World } from "./world.ts";

export const REPO = "acme/api";
const agents = { builder: { runtime: "claude" }, reviewer: { runtime: "claude" } };

/**
 * A hub in memory. It and each job have their own instance of the engine, but they share the process, so the repo's
 * workflow isn't isolated. `others` has the workflows of the jobs that don't run `repoWorkflow`.
 */
export const memoryHub = (repoWorkflow: any, { repo = REPO, now, others = {} }: { repo?: string; now?: () => number; others?: Record<string, any> } = {}) => {
  const world = new World();
  if (now) world.now = now;
  const instances = new Map<string, ReturnType<typeof createTestSdk<any>>>();
  const instanceOf = (job: string) => {
    const known = instances.get(job);
    if (known) return known;
    const made = createTestSdk({
      ...instanceWorkflows({
        request: (_repo, from, request) => takeRequest(sdk, from, request),
        finish: (_repo, from, end) => finishJob(sdk.runtime.stores, from, end),
      }, Object.keys(publicWorkflows({} as Ports))),
      repo: others[job] ?? repoWorkflow,
    } as Record<string, any>, { clock: () => world.now() });
    instances.set(job, made);
    return made;
  };
  const ports: Ports = {
    ...world.ports,
    jobs: {
      start: async (repo, job, params) => {
        await instanceOf(job).trigger({ workflowId: "main", executionId: "main", idempotent: true, params, context: { repo, job } });
      },
      answer: (_repo, job, request, outcome) => saveAnswer(instanceOf(job).runtime.stores, request, outcome),
      // The instances go away with the test.
      remove: async () => {},
    },
  };
  const sdk = createTestSdk(hubWorkflows(ports) as Record<string, any>, { clock: () => world.now() });
  const stores = sdk.runtime.stores;
  world.signal = (run, signal) => signalRun(stores, ports, run, signal);
  return {
    world, sdk, stores,
    start: (issue: number, name = "feature", limitMs?: number) => sdk.trigger({
      workflowId: "job", executionId: `job-${issue}`, context: { job: `job-${issue}` },
      params: { ...(limitMs && { limitMs }), name, repo, issue: { number: issue, title: `Issue ${issue}`, body: null }, agents, secrets: ["TOKEN"] },
    }),
    outcome: async (issue: number) => {
      const result = await sdk.wait(`job-${issue}`, { timeout: 20_000 });
      if (result?.status !== "completed") throw new Error(`job-${issue} is ${result?.status}`);
      return result.result as string;
    },
    pause: (paused: boolean, issue?: number, request?: Partial<PauseRequest>) => pauseJobs(stores, repo, { paused, issue, ...request }),
    signal: world.signal,
    request: (job: string, request: Parameters<typeof takeRequest>[2]) => takeRequest(sdk, job, request),
    stopJobs: (issue: number, by: string, job?: string) => stopJobs(stores, repo, { issue, by, job }),
    stop: () => Promise.all([sdk, ...instances.values()].map(({ dispatcher }) => dispatcher.stop())),
  };
};

/** Waits until the condition is true. */
export const until = async (condition: () => unknown, what = "the condition") => {
  for (let i = 0; i < 4000; i++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${what}.`);
};
