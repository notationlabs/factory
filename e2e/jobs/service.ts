import { WorkflowService } from "@notation/durable/cloudflare";
import repo from "factory:workflow";

/**
 * Runs a repo's workflow in an isolate of its own. The repo's code shares the isolate, so it can take the connection
 * that comes with the delivery. The connection reaches only this delivery of the job's own instance of Durable.
 */
export class Workflows extends WorkflowService({ router: { repo } }) {}

export default { fetch: () => new Response(null, { status: 404 }) };
