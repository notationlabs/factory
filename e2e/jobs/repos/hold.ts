import { workflow } from "@notation/durable";
import { edit, lock, review } from "@notation/factory/steps";
import * as github from "@notation/factory-github/steps";

/** A repo's workflow that has an approved change and a lock, and then a delivery that runs for some seconds. */
export default workflow<any, any>(async function* (step) {
  const main = yield* step.call("main", github.base());
  const pull = yield* step.call("publish", github.publish(yield* step.call("edit", edit({ id: "builder" }, { at: main }))));
  const opinion = yield* step.call("review", review({ id: "reviewer" }, { at: pull }));
  yield* lock(step, "merge", { name: "hold" }, async function* () {
    yield* step.run("hold", () => new Promise<void>((resolve) => { setTimeout(resolve, 4_000); }));
  });
  return JSON.stringify({ pull: pull.id, review: opinion.id, merged: yield* step.call("merge", github.merge(pull, [opinion])) });
});
