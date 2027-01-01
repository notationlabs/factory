import type { WorkflowCall } from "@notation/durable";
import type { PublicWorkflows } from "../jobs/index.ts";

/**
 * Describes a step that the hub runs. The workflow's code has no credentials, so passing this to `step.call` is its only
 * way to do something.
 */
export const hubCall = <Result>(workflowId: keyof PublicWorkflows, params: Record<string, unknown>): WorkflowCall<Result> => ({ workflowId, params });
