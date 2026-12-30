import type { Agent, ContainerContract } from "../contracts/outpost.ts";
import type { BaseCommit, Change, CheckResults, CommandResult, CreatedIssue, JobContext, PullRequest, Review, Workflow } from "../contracts/job.ts";
import type { JobProgress, JobReplay, StepArgs, StepKind, StepRequest } from "../lib/job-protocol.ts";

/** Gives the workflow the same time and random numbers in every replay. */
const fixGlobals = (started: number) => {
  const RealDate = Date;
  const random = Math.random;
  let now = started;
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number | string | Date]) {
      super(...(args.length ? args : [now]) as [number]);
    }
    static override now = () => now;
  } as DateConstructor;
  let seed = started % 2147483647 || 1;
  // The Lehmer generator. https://en.wikipedia.org/wiki/Lehmer_random_number_generator
  Math.random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  return {
    setTime: (time: number) => { now = time; },
    restore: () => {
      globalThis.Date = RealDate;
      Math.random = random;
    },
  };
};

const message = (error: unknown) =>
  (error instanceof Error && error.name === "Error" ? error.message : String(error)) || "The workflow failed.";

/** A promise that the workflow doesn't wait for must not end the isolate when it rejects. */
const quiet = <T>(promise: Promise<T>) => {
  promise.catch(() => {});
  return promise;
};

const containerId = (container?: ContainerContract) => {
  // The config runs without a type check. Without this error, a step with a wrong value would run in the job's container.
  if (container !== undefined && (typeof container?.id !== "string" || !Array.isArray(container.runtimes))) {
    throw new Error("The `container` of a step must be a Container.");
  }
  return container?.id;
};

/**
 * Runs a workflow from its start, and gives it the results of the steps that ended, one at a time and in their original
 * order. So the workflow asks for the same steps, with the same numbers, in every replay. Resolves when the workflow
 * ends, or waits for a step that hasn't ended.
 */
export const replay = async (load: () => Promise<Workflow>, input: JobReplay): Promise<JobProgress> => {
  const { setTime, restore } = fixGlobals(input.started);
  try {
    return await run(await load(), input, setTime);
  } finally {
    restore();
  }
};

const run = async (workflow: Workflow, input: JobReplay, setTime: (time: number) => void): Promise<JobProgress> => {
  const steps: StepRequest[] = [];
  const waiting = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  let end: JobProgress["end"];

  const step = <T>(kind: StepKind, args: StepArgs[StepKind]) =>
    quiet(new Promise<T>((resolve, reject) => {
      // The JSON is what the hub saves, so a value that the workflow changes later doesn't change the step.
      steps.push(JSON.parse(JSON.stringify({ kind, args })) as StepRequest);
      waiting.set(steps.length - 1, { resolve, reject });
    }));
  const ref = (value: { step: number }, what: string) => {
    if (typeof value?.step !== "number") throw new Error(`${what} must be a value that a step of this job returned.`);
    return value.step;
  };
  const start = async (at?: BaseCommit | PullRequest) => ref(at ?? await job.base(), "`at`");
  const job: JobContext = {
    repo: input.repo,
    issue: input.issue,
    base: () => step<BaseCommit>("base", {}),
    edit: (agent, { at, base, name = agent.id, context, secrets, notes, container } = {}) => quiet((async () =>
      step<Change>("edit", {
        agent: agent.id, name, at: await start(at), ...(base && { base: ref(base, "`base`") }), context, secrets, notes,
        container: containerId(container),
      }))()),
    review: <V extends string>(agent: Agent, { at, name = agent.id, verdicts, context, secrets, notes, container }: Parameters<JobContext["review"]>[1] = {}) =>
      quiet((async () => step<Review<V>>("review", {
        agent: agent.id, name, at: await start(at), verdicts: [...(verdicts ?? ["approved", "fix"])], context, secrets, notes,
        container: containerId(container),
      }))()),
    exec: (command, { at, name = "exec", env, secrets, container } = {}) => quiet((async () =>
      step<CommandResult>("exec", { command, name, at: await start(at), env, secrets, container: containerId(container) }))()),
    publish: async (change, { title, body } = {}) => step<PullRequest>("publish", { change: ref(change, "The change"), title, body }),
    checks: async (pull, names) => step<CheckResults>("checks", { pull: ref(pull, "The pull request"), names }),
    merge: async (pull, approvals) => step<boolean>("merge", {
      pull: ref(pull, "The pull request"), approvals: approvals.map((approval) => ref(approval, "An approval")),
    }),
    comment: async (text, { on } = {}) => step<void>("comment", { text, ...(on && { on: ref(on, "The pull request") }) }),
    createIssue: async ({ repo, title, body, pull }) =>
      step<CreatedIssue>("issue", { repo, title, body, ...(pull && { on: ref(pull, "The pull request") }) }),
    lock: async <T>(name: string, options: { limit?: number } | (() => Promise<T>), task?: () => Promise<T>) => {
      const [{ limit = 1 }, locked]: [{ limit?: number }, () => Promise<T>] = typeof options === "function" ? [{}, options] : [options, task!];
      const lock = steps.length;
      await step("lock", { name, limit });
      try {
        return await locked();
      } finally {
        await step("unlock", { lock });
      }
    },
  };

  void Promise.resolve().then(() => workflow(job)).then(
    (text) => { end ??= typeof text === "string" && text.trim() ? { text } : {}; },
    (error) => { end ??= { error: message(error) }; },
  );
  // A timer runs after all the promises that can settle now. Anything else that the workflow waits for gets a second.
  const settle = async () => {
    await new Promise((resolve) => setTimeout(resolve));
    for (let i = 0; i < 100 && !end && !waiting.size; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await settle();
  for (const { step: number, at, value, error } of input.results) {
    if (end) break;
    const waiter = waiting.get(number);
    // The hub compares the steps, and reports the difference.
    if (!waiter) break;
    waiting.delete(number);
    setTime(at);
    if (error === undefined) waiter.resolve(value);
    else waiter.reject(new Error(error));
    await settle();
  }
  return { steps, ...(end && { end }) };
};
