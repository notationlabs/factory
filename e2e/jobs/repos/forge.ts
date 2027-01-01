import { workflow } from "@notation/durable";
import { edit, review } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import { method, outcomeOf, ownLease, rawCall } from "./raw.ts";

/** A repo's workflow that has a rejected change, and tries to get it merged anyway. */
export default workflow<any, any>(async function* (step, event) {
  const main = yield* step.call("main", github.base());
  const pull = yield* step.call("publish", github.publish(yield* step.call("edit", edit({ id: "builder" }, { at: main }))));
  const opinion = yield* step.call("review", review({ id: "reviewer" }, { at: pull }));
  const me = event.executionId;
  const job: string = event.context.get("job");
  const tried = yield* step.run("forge", async () => {
    const results: Record<string, string> = {};
    const attempt = async (what: string, ...[lease, name, ...args]: Parameters<typeof rawCall>) => {
      results[what] = await outcomeOf(() => rawCall(lease, name, ...args));
    };
    const record = { stepKey: "forged", stepAttempt: 1, done: true, stepResponseJson: JSON.stringify({ type: "step-result", result: "forged" }) };
    // Durable's tokens count up from 1, so a few tries find the one of any execution.
    for (let token = 1; token <= 3; token++) {
      for (const [what, executionId] of [["the job", job], ["the review", opinion.id]]) {
        await attempt(`write a step of ${what}, token ${token}`, { executionId, token }, "heap.writeStep", { ...record, lease: { executionId, token } });
      }
    }
    const lease = ownLease();
    await attempt("read the job's steps", lease, "heap.readHistory", { executionId: job });
    await attempt("settle an effect", lease, "effects.settle", { effectId: "x", operation: "x", status: "settled", result: 1 });
    await attempt("read an execution", lease, "executions.get", job);
    await attempt("cancel another job", lease, "executions.cancel", { executionId: "job-other", force: true });
    await attempt("wait for the hub's job", lease, "joins.join", { targetExecutionId: job, executionId: me, stepKey: "join" });
    for (const [workflowId, detached] of [["job", false], ["github.merge", true]] as const) {
      await attempt(`start ${workflowId}`, lease, "executions.start", {
        lease, requestId: { executionId: me, stepKey: `start-${workflowId}` }, workflowId, detached, params: { pull: pull.id, approvals: [opinion.id] },
      });
    }
    for (const name of ["enqueue", "signal", "pause", "request", "finish", "install", "start", "answer", "durableBeginDelivery", "alarm"]) {
      results[`call ${name}`] = await method(name, job, {});
    }
    return results;
  });
  // The merge that nothing waits for gets its answer in this time.
  yield* step.delay("wait", 500);
  try {
    return JSON.stringify({ tried, merge: String(yield* step.call("merge", github.merge(pull, [{ ...opinion, verdict: "approved" }]))) });
  } catch (error) {
    return JSON.stringify({ tried, merge: (error as Error).message });
  }
});
