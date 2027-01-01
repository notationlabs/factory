import { type StepRunner, WorkflowJoinError } from "@notation/durable";
import type { PublicWorkflows } from "../jobs/index.ts";

type Result<Id extends keyof PublicWorkflows> =
  PublicWorkflows[Id] extends (...args: any[]) => AsyncGenerator<any, infer R> ? R : never;

/**
 * Has the hub run one of its workflows, and waits for the result. The repo's code has no credentials, so this is its
 * only way to do something. An error of the hub's workflow is thrown as it is, so a workflow can catch it.
 */
export async function* callHub<T>(step: StepRunner, key: string, workflowId: keyof PublicWorkflows, params: Record<string, unknown>) {
  try {
    return (yield* step.call(key, { workflowId, params } as never)) as T;
  } catch (error) {
    if (error instanceof WorkflowJoinError && error.code === "JOINED_EXECUTION_FAILED" && error.cause) throw error.cause;
    throw error;
  }
}
export type { Result };
