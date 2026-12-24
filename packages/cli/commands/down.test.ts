import assert from "node:assert/strict";
import { test } from "node:test";
import { downPreview } from "./down.ts";

const app = { id: "gh-app", type: "github/apps/App", decision: "noop" };
const worker = { id: "router-worker", type: "cloudflare/workers/WorkerScript", decision: "update" };
const missing = { id: "new-worker", type: "cloudflare/workers/WorkerScript", decision: "create" };

test("the preview lists what exists, and says what stays and why", () => {
  const preview = downPreview({ nodes: [app, worker, missing] }, ["acme/api"])!;
  const [deleted, kept] = preview.split("It doesn't delete:");
  assert.match(deleted!, /router-worker/);
  assert.match(deleted!, /acme\/api/);
  assert.doesNotMatch(preview, /new-worker/);
  assert.doesNotMatch(deleted!, /gh-app/);
  assert.match(kept!, /gh-app\n    GitHub has no API/);
});

test("the preview says that every outpost goes, with or without the repos that you can see", () => {
  for (const repos of [undefined, ["acme/api"]]) assert.match(downPreview({ nodes: [worker] }, repos)!, /containers of every outpost/);
});

test("there's no preview when none of the hub's resources exist", () => {
  assert.equal(downPreview({ nodes: [missing] }), undefined);
});
