import type { StepRunner } from "@notation/durable";
import { hubCall } from "./call.ts";

export { hubCall };

// The steps of a job's workflow. Most functions only describe a step, which starts when the workflow passes it to `step.call`.

/** A value that the hub made. The hub looks it up by its `id`, so changing the other fields has no effect on it. */
export type Made = { readonly id: string };
/** What an agent wrote for the step's `notes`. It's empty if the agent had nothing to write. */
type Notes = { readonly notes?: string };
export type Change = Made & Notes & { readonly summary: string; readonly files: string[] };
export type Review<Verdict extends string = "approved" | "fix"> = Made & Notes & { readonly commit: string; readonly verdict: Verdict; readonly summary: string };
export type CommandResult = Made & { readonly commit: string; readonly code: number | null; readonly stdout: string; readonly stderr: string };

type AgentRef = { readonly id: string };
type ContainerRef = { readonly id: string };
type RunOptions = {
  /** A base commit or a pull request, which the package of the code host makes. */
  at: Made;
  name?: string;
  secrets?: string[];
  /** The container of the outpost that the step runs in a new instance of. The default is the job's `container`. */
  container?: ContainerRef;
};
type AgentOptions = RunOptions & {
  context?: Record<string, unknown>;
  /** Asks the agent for a text apart from its summary, such as "What the docs don't say about the API". The result has it as `notes`. */
  notes?: string;
};

/** Runs an agent that changes the code. With `base`, it first merges that commit, and resolves the conflicts. */
export const edit = (agent: AgentRef, { at, base, container, name = agent.id, ...options }: AgentOptions & { base?: Made }) =>
  hubCall<Change>("factory.edit", { ...options, name, agent: agent.id, at: at.id, container: container?.id, ...(base && { base: base.id }) });

/** Runs an agent that evaluates a commit, and can't change it. */
export const review = <Verdict extends string = "approved" | "fix">(
  agent: AgentRef, { at, container, name = agent.id, verdicts, ...options }: AgentOptions & { verdicts?: readonly Verdict[] },
) => hubCall<Review<Verdict>>("factory.review", { ...options, name, agent: agent.id, at: at.id, container: container?.id, verdicts: [...(verdicts ?? ["approved", "fix"])] });

/** Runs a shell command in a clean checkout. Use `env` to pass text from an issue, which isn't safe to put in a command. */
export const run = (command: string, { at, container, name = command.split("\n")[0].slice(0, 80), ...options }: RunOptions & { env?: Record<string, string> }) =>
  hubCall<CommandResult>("factory.run", { ...options, name, command, at: at.id, container: container?.id });

/**
 * Runs `task` while the job has a place in the lock `name`, which all jobs of the repo share. Jobs get their places in
 * the order that they ask. `limit` is how many jobs can have one at the same time.
 */
export async function* lock<T>(step: StepRunner, key: string, { name, limit = 1 }: { name: string; limit?: number }, task: () => AsyncGenerator<any, T>) {
  const { id } = yield* step.call(`${key}:lock`, hubCall<Made>("factory.lock", { name, limit }));
  try {
    return yield* task();
  } finally {
    yield* step.call(`${key}:unlock`, hubCall("factory.unlock", { lock: id }));
  }
}
