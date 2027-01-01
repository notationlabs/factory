import { defineStore, RetryableError, workflow } from "@notation/durable";
import type { StoreClient, WorkflowGenerator } from "@notation/durable/runtime";
import * as v from "valibot";

// Each job has its own instance of Durable, with its own database. This is the hub's code in that instance. The repo's
// workflow can change everything in the database, so the hub trusts nothing that comes from there.

export type Outcome = { result: unknown } | { error: string };

/** A step that a job's workflow wants from the hub. `id` is the ID of the execution that waits for it. */
export type StepRequest = { id: string; workflowId: string; params: unknown };

/** The calls from a job's instance to the hub. Both must be safe to repeat. */
export type HubLink = {
  request(repo: string, job: string, request: StepRequest): Promise<void>;
  finish(repo: string, job: string, end: Outcome): Promise<void>;
};

/** The hub's answer to a request. Its ID is the ID of the request. */
const Answer = defineStore("factory.answer", v.object({ outcome: v.optional(v.any()) }), { initial: () => ({}) });

/** Saves the hub's answer, which wakes the workflow that waits for it. */
export const saveAnswer = async (stores: Pick<StoreClient, "store">, request: string, outcome: Outcome) => {
  await stores.store(Answer, request).update((draft) => { draft.outcome ??= outcome; });
};

/**
 * Makes a call to another instance. The other side can restart at any moment, also after it did what the call asks. So
 * the call must be safe to repeat, and is made again for a day.
 */
export const deliver = async (call: () => Promise<void>) => {
  try {
    await call();
  } catch (error) {
    throw new RetryableError(String(error), { maxAttempts: 5_760, retryInterval: 15_000 });
  }
};

/** The message of the error that a step or the workflow threw, without what `step.call` puts around it. */
const messageOf = (error: unknown): string => {
  const { cause, message, name } = error as Error;
  return name === "WorkflowJoinError" && cause instanceof Error ? messageOf(cause) : message;
};

/**
 * The workflows of a job's instance, next to the repo's own workflow `repo`. For each step in `stepIds` there is a
 * workflow that asks the hub for it and waits for the answer. Start `main` with the job and its repo as the context.
 * Durable copies the context to the children, and has no call that lets them change it.
 */
export const instanceWorkflows = (hub: HubLink, stepIds: string[]) => ({
  main: workflow<any, void>(async function* (step, event) {
    let end: Outcome;
    try {
      end = { result: yield* step.call<WorkflowGenerator<any, unknown, any>>("workflow", { workflowId: "repo", params: event.params }) };
    } catch (error) {
      end = { error: messageOf(error) };
    }
    yield* step.run("finish", () => deliver(() => hub.finish(event.context.get("repo"), event.context.get("job"), end)));
  }),
  ...Object.fromEntries(stepIds.map((workflowId) => [workflowId, workflow<any, any>(async function* (step, event) {
    const { executionId: id, params, context } = event;
    yield* step.run("ask", () => deliver(() => hub.request(context.get("repo"), context.get("job"), { id, workflowId, params })));
    const outcome: Outcome = yield* step.store(Answer, { id }).when("answer", (state) => state.outcome);
    if ("error" in outcome) throw new Error(outcome.error);
    return outcome.result;
  })])),
});
