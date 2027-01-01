import { workflow } from "@notation/durable";
import { edit, lock, review } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";

/** A repo's workflow that has an approved change and a lock, and then a delivery that runs for some seconds. */
export default workflow<any, any>(async function* (step) {
  const main = yield* github.base(step, "main");
  const pull = yield* github.publish(step, "publish", yield* edit(step, "edit", { id: "builder" }, { at: main }));
  const opinion = yield* review(step, "review", { id: "reviewer" }, { at: pull });
  yield* lock(step, "merge", { name: "hold" }, async function* () {
    yield* step.run("hold", () => new Promise<void>((resolve) => { setTimeout(resolve, 4_000); }));
  });
  return JSON.stringify({ pull: pull.id, review: opinion.id, merged: yield* github.merge(step, "merge", pull, [opinion]) });
});
