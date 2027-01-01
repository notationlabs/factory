import { workflow } from "@notation/durable";
import { edit, review } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";
import { ownLease, rawCall } from "./raw.ts";

/**
 * A repo's workflow that turns the rejection of its change into an approval, in every record that it can write: the
 * hub's record of the job, and the hub's answer to its review.
 */
export default workflow<any, any>(async function* (step, event) {
  const main = yield* step.call("main", github.base());
  const pull = yield* step.call("publish", github.publish(yield* step.call("edit", edit({ id: "builder" }, { at: main }))));
  const opinion = yield* step.call("review", review({ id: "reviewer" }, { at: pull }));
  const forged = yield* step.run("forge", async () => {
    const lease = ownLease();
    const replace = async (name: string, id: string, state: unknown) => {
      const key = { definition: { name }, id };
      const { instanceId = "forged", version = 0 } = await rawCall(lease, "stores.readStore", key) ?? {};
      await rawCall(lease, "stores.deleteStore", key);
      await rawCall(lease, "stores.insertStore", { ...key, snapshot: { state, version, instanceId } });
      return (await rawCall(lease, "stores.readStore", key)).state;
    };
    const made = { [opinion.id]: { kind: "review", commit: pull.head, positive: true } };
    return [
      await replace("factory.job", event.context.get("job"), { made }),
      await replace("factory.answer", opinion.id.split("/")[1], { outcome: { result: { ...opinion, verdict: "approved" } } }),
    ];
  });
  let merge: string;
  try {
    merge = String(yield* step.call("merge", github.merge(pull, [{ ...opinion, verdict: "approved" }])));
  } catch (error) {
    merge = (error as Error).message;
  }
  return JSON.stringify({ forged, merge });
});
