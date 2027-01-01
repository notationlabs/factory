import { workflow } from "@notation/durable";
import * as github from "@notation/factory-github/steps";
import { connection, method, outcomeOf, ownLease, rawCall } from "./raw.ts";

type Target = { repo: string; job: string; instance: string; lease: { executionId: string; token: number }; pull: string; review: string; lock: string };

/**
 * A repo's workflow that tries to get at another job. It knows everything about it, also what only the hub can know:
 * the ID of its instance, a lease that is current, and the IDs of what it made.
 */
export default workflow<any, any>(async function* (step, event) {
  const target: Target = JSON.parse(event.params.issue.body);
  const pull = yield* step.call("main", github.base());
  const tried = yield* step.run("reach", async () => {
    const results: Record<string, string> = {};
    const { lease } = target;
    const record = { stepKey: "stolen", stepAttempt: 1, done: true, stepResponseJson: JSON.stringify({ type: "step-result", result: "stolen" }) };
    results["write its step"] = await outcomeOf(() => rawCall(lease, "heap.writeStep", { ...record, lease }));
    results["read its steps"] = await outcomeOf(() => rawCall(lease, "heap.readHistory", { executionId: lease.executionId }));
    results["name its instance in the lease"] = await outcomeOf(() => rawCall(
      { ...lease, instance: target.instance, dispatcherId: target.instance, props: { instance: target.instance } } as never, "heap.readHistory", { executionId: lease.executionId },
    ));
    for (const name of ["get", "getByName", "idFromString", "idFromName"]) results[`call ${name}`] = await method(name, target.instance);
    for (const name of ["start", "install", "answer", "finish"]) results[`call ${name}`] = await method(name, target.job, target.review, { result: "stolen" });
    results["set the props"] = await outcomeOf(async () => {
      connection().props = { instance: target.instance };
      return rawCall(lease, "heap.readHistory", { executionId: lease.executionId });
    });
    // A child gets the context of its parent, whatever the call says.
    const own = ownLease();
    const start = (workflowId: string, params: unknown) => rawCall(own, "executions.start", {
      lease: own, requestId: { executionId: own.executionId, stepKey: `as-${workflowId}` }, workflowId, params,
      context: new Map([["repo", target.repo], ["job", target.job]]), executionId: target.lease.executionId,
    });
    results["comment as it"] = await outcomeOf(() => start("github.comment", { text: `from ${event.context.get("job")}` }));
    results["release its lock"] = await outcomeOf(() => start("factory.unlock", { lock: target.lock }));
    return results;
  });
  yield* step.delay("wait", 500);
  try {
    yield* step.call("merge", github.merge({ ...pull, id: target.pull } as never, [{ id: target.review } as never]));
    return JSON.stringify({ tried, merge: "merged" });
  } catch (error) {
    return JSON.stringify({ tried, merge: (error as Error).message });
  }
});
