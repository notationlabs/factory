import type { StepRunner } from "@notation/durable";
import { callHub } from "./call.ts";

export { callHub };

// The steps of a job's workflow. Each function takes the workflow's `step` and a key that is unique in it.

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
export const edit = (step: StepRunner, key: string, agent: AgentRef, { at, base, container, name = agent.id, ...options }: AgentOptions & { base?: Made }) =>
  callHub<Change>(step, key, "factory.edit", { ...options, name, agent: agent.id, at: at.id, container: container?.id, ...(base && { base: base.id }) });

/** Runs an agent that evaluates a commit, and can't change it. */
export const review = <Verdict extends string = "approved" | "fix">(
  step: StepRunner, key: string, agent: AgentRef, { at, container, name = agent.id, verdicts, ...options }: AgentOptions & { verdicts?: readonly Verdict[] },
) => callHub<Review<Verdict>>(step, key, "factory.review", { ...options, name, agent: agent.id, at: at.id, container: container?.id, verdicts: [...(verdicts ?? ["approved", "fix"])] });

/** Runs a shell command in a clean checkout. Use `env` to pass text from an issue, which isn't safe to put in a command. */
export const run = (step: StepRunner, key: string, command: string, { at, container, name = key, ...options }: RunOptions & { env?: Record<string, string> }) =>
  callHub<CommandResult>(step, key, "factory.run", { ...options, name, command, at: at.id, container: container?.id });

/**
 * Runs `task` while the job has a place in the lock `name`, which all jobs of the repo share. Jobs get their places in
 * the order that they ask. `limit` is how many jobs can have one at the same time.
 */
export async function* lock<T>(step: StepRunner, key: string, { name, limit = 1 }: { name: string; limit?: number }, task: () => AsyncGenerator<any, T>) {
  const { id } = yield* callHub<Made>(step, `${key}:lock`, "factory.lock", { name, limit });
  try {
    return yield* task();
  } finally {
    yield* callHub(step, `${key}:unlock`, "factory.unlock", { lock: id });
  }
}
