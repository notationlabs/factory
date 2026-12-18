import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { buildLog, deleteWorker, image, outposts, resources, stage, startHub, stopHub, waitFor } from "./hub.ts";

// The tests run in order, and each starts from the outpost that the one before
// it left. A build takes minutes, so an outpost for each test would be slow.

let hub: Awaited<ReturnType<typeof startHub>>;

/** Waits for the build, and fails with its log if it didn't succeed. */
const succeeded = async (container: string, commit: Parameters<typeof hub.built>[1]) => {
  const build = await hub.built(container, commit);
  if (build.state !== "success") assert.fail(`The build of ${container} from ${commit} ended as ${build.state}: ${build.summary}\n${await buildLog(build)}`);
};
let stopped = false;

before(async () => {
  console.log(`The stage is ${stage}. If the run is cut off, run it again with E2E_STAGE=${stage} to delete its hub.`);
  hub = await startHub();
});

after(async () => {
  if (!stopped) await stopHub();
});

test("a new hub deploys the repo's outpost, and builds its container", async () => {
  const status = await hub.deployed("first");
  assert.equal(status.state, "deployed", status.error);
  assert.deepEqual(status.builds, ["dev"]);
  await succeeded("dev", "first");
  const [worker, ...others] = await outposts();
  assert.deepEqual(others, []);
  assert.ok(await image(worker!));
});

test("a commit that doesn't change the outpost builds nothing", async () => {
  await hub.push("unchanged");
  const status = await hub.deployed("unchanged");
  assert.equal(status.state, "deployed", status.error);
  assert.equal(status.builds, undefined);
});

test("a commit during a build replaces the build", async () => {
  const [worker] = await outposts();
  const before = await image(worker!);
  await hub.push("second");
  assert.deepEqual((await hub.deployed("second")).builds, ["dev"]);
  await hub.push("third");
  const status = await hub.deployed("third");
  assert.equal(status.state, "deployed", status.error);
  assert.deepEqual(status.builds, ["dev"]);
  await succeeded("dev", "third");
  // Cloudflare rolls the new image out to the container application after the build.
  await waitFor("the new image", 5, async () => (await image(worker!)) !== before);
});

test("a container whose image doesn't build is reported as failed, and the other one still builds", async () => {
  await hub.push("broken");
  // Each container's build has all of `.factory/`, so the new file rebuilds `dev` too.
  assert.deepEqual((await hub.deployed("broken")).builds, ["dev", "ci"]);
  assert.equal((await hub.built("ci", "broken")).state, "failure");
  await succeeded("dev", "broken");
  assert.equal((await outposts()).length, 2);
});

test("a container that a commit removes is deleted", async () => {
  await hub.push("removed");
  const status = await hub.deployed("removed");
  assert.equal(status.state, "deployed", status.error);
  await waitFor("the container's Worker to be deleted", 2, async () => (await outposts()).length === 1);
});

test("an outpost Worker that was deleted by hand is created and built again", async () => {
  const [worker] = await outposts();
  await deleteWorker(worker!);
  await hub.push("first");
  const status = await hub.deployed("first");
  assert.equal(status.state, "deployed", status.error);
  await succeeded("dev", "first");
  assert.deepEqual(await outposts(), [worker]);
});

test("a repo without .factory/infra.ts loses its outpost", async () => {
  await hub.push("none");
  await hub.deployed("none");
  await waitFor("the outpost to be deleted", 2, async () => !(await outposts()).length);
  assert.deepEqual((await resources()).applications, []);
});

test("deleting the hub leaves nothing on the account", async () => {
  // An outpost that the hub has to delete with itself.
  await hub.push("second");
  assert.equal((await hub.deployed("second")).state, "deployed");
  await stopHub();
  stopped = true;
  await waitFor("the hub's resources to be deleted", 2, async () => !Object.values(await resources()).flat().length).catch(() => {});
  assert.deepEqual(await resources(), { workers: [], kv: [], applications: [], artifacts: [], buckets: [] });
});
