import { workflow } from "@notation/durable";
import * as github from "@notation/factory-github/steps";
import { ownLease, rawCall } from "./raw.ts";

/** A repo's workflow that makes the hub believe that it ended, and then goes on. */
export default workflow<any, any>(async function* (step, event) {
  if (event.params.again) return "It ended early.";
  yield* step.run("leave", () => rawCall(ownLease(), "executions.start", {
    lease: ownLease(), requestId: { executionId: event.executionId, stepKey: "again" }, workflowId: "main", params: { again: true },
  }));
  yield* step.delay("wait", 1000);
  yield* step.call("comment", github.comment("It still runs."));
});
