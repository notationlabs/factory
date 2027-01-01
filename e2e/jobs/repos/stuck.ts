import { workflow } from "@notation/durable";
import { lock } from "@notation/factory/steps";

/** A repo's workflow that takes the lock for merges and never ends. */
export default workflow<any, any>(async function* (step) {
  yield* lock(step, "merge", { name: "merge" }, async function* () {
    for (let n = 0; ; n++) yield* step.delay(`wait:${n}`, 1000);
  });
});
