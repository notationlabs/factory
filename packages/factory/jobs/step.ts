import { RetryableError, type StepRunner, workflow } from "@notation/durable";
import type { JobAction, JobResponse } from "../router/index.ts";
import * as v from "valibot";
import { deliver, type Outcome } from "./instance.ts";
import { type Ports, Refusal } from "./ports.ts";
import { isPaused, JobRecord, type JobState, type Made, queueOf, type QueueState } from "./stores.ts";

/** What a workflow of the hub gets, next to its params. */
export type HubStep = {
  step: StepRunner;
  /** The ID of this execution, which is also the ID of what it makes. */
  id: string;
  /** The ID of the job. The hub sets it from the instance that the request came from. */
  job: string;
  repo: string;
  issue: JobState["issue"];
  /** With these, the code host acts only while the hub and the outpost still allow the job. */
  settings?: unknown;
  record: ReturnType<typeof recordOf>;
};

/** A workflow that asks for more steps than this probably never ends. */
const MAX_STEPS = 500;

const recordOf = (step: StepRunner, job: string) => step.store(JobRecord, { id: job });

/** Runs a wait that the job can't help, such as a pause. Its time doesn't count towards the job's time limit. */
export async function* uncounted<T>(ports: Ports, { record }: HubStep, key: string, wait: () => AsyncGenerator<any, T>): AsyncGenerator<any, T> {
  yield* record.update(`${key}:begin`, ({ waits }) => { if (!waits.open++) waits.since = ports.now(); });
  const end = () => record.update(`${key}:end`, ({ waits }) => { if (!--waits.open) waits.total += ports.now() - waits.since; });
  let result: T;
  try {
    result = yield* wait();
  } catch (error) {
    yield* end();
    throw error;
  }
  yield* end();
  return result;
}

/** Waits while the job is paused, so that the hub starts nothing for it. Throws if the job has ended. */
export async function* gate(ports: Ports, hub: HubStep, key: string) {
  const { step, repo, job } = hub;
  const queue = queueOf(step, repo);
  const stateOf = (state: QueueState) => !(job in state.jobs) ? "ended" : isPaused(state, job) ? "paused" : "open";
  let state: string = yield* queue.select(key, stateOf);
  if (state === "paused") {
    state = yield* uncounted(ports, hub, `${key}:pause`, () => queue.when(`${key}:open`, (queue) => {
      const state = stateOf(queue);
      return state !== "paused" && state;
    }));
  }
  if (state === "ended") throw new Error("The job has ended.");
}

/**
 * A workflow of the hub that a repo's workflow can ask for. `params` come from code that the hub doesn't trust, so they
 * are parsed, and can only name what the job made by its ID. The outcome goes to the job's instance.
 */
export const hubStep = <const S extends v.GenericSchema, R>(ports: Ports, schema: S, run: (hub: HubStep, params: v.InferOutput<S>) => AsyncGenerator<any, R>) =>
  workflow<any, R>(async function* (step, event): AsyncGenerator<any, any> {
    const job: string = event.context.get("job");
    const record = recordOf(step, job);
    const { state: { repo, issue, settings, steps } } = yield* record.update("job", (draft) => {
      if (++draft.steps > MAX_STEPS) draft.end ??= { error: `The workflow asked for more than ${MAX_STEPS} steps.` };
    });
    const hub: HubStep = { step, id: event.executionId, job, repo, issue, settings, record };
    let outcome: Outcome;
    try {
      if (steps > MAX_STEPS) throw new Error("The job has ended.");
      const params = v.parse(schema, event.params);
      yield* gate(ports, hub, "gate");
      outcome = { result: yield* run(hub, params) };
    } catch (error) {
      outcome = { error: (error as Error).message };
    }
    yield* step.run("answer", () => deliver(() => ports.jobs.answer(repo, job, event.context.get("request"), outcome)));
  });

/** Saves what this execution made in the hub's record of the job. */
export async function* save({ record, id }: HubStep, made: Made) {
  yield* record.update("save", (draft) => { draft.made[id] = made; });
}

/** Reads what a step of this job made. An ID from another job isn't in the record. */
export const find = <K extends Made["kind"]>(made: JobState["made"], id: string, ...kinds: K[]): Extract<Made, { kind: K }> => {
  const found = Object.hasOwn(made, id) ? made[id] : undefined;
  if (!found || !(kinds as string[]).includes(found.kind)) throw new Error(`${id} isn't a ${kinds.join(" or ")} of this job.`);
  return found as Extract<Made, { kind: K }>;
};

/** Asks the code host for something, and tries again if it can't be reached. A refusal is an error. */
export async function* act<K extends JobResponse["kind"]>(ports: Ports, { step, repo, settings }: HubStep, key: string, action: () => JobAction | Promise<JobAction>, ...kinds: K[]) {
  return (yield* step.run(key, async () => {
    let response: JobResponse;
    try {
      response = await ports.act(repo, await action(), settings);
    } catch (error) {
      if (error instanceof Refusal) throw error;
      throw new RetryableError(String(error), { maxAttempts: 8, retryInterval: 15_000 });
    }
    if (response.kind === "blocked") throw new Error(response.reason);
    if (!(kinds as string[]).includes(response.kind)) throw new Error(`The code host answered ${action.name || "an action"} with ${response.kind}.`);
    return response as any;
  })) as JobResponse & { kind: K };
}
