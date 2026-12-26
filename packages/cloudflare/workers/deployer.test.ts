import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { unstable_startWorker } from "wrangler";

const outpostDir = join(import.meta.dirname, "../../../examples/outpost-1/.factory");
const REPO = "djgrant/notation-factory-test-outpost-1";

let worker: Awaited<ReturnType<typeof unstable_startWorker>>;

before(async () => {
  worker = await unstable_startWorker({
    config: join(import.meta.dirname, "test/wrangler.jsonc"),
    dev: { server: { port: 0 }, inspector: false, logLevel: "error" },
  });
  await worker.ready;
});

after(() => worker?.dispose());

const evaluate = async (files: Record<string, string>) => {
  const response = await worker.fetch("http://deployer/", {
    method: "POST",
    body: JSON.stringify({ repo: REPO, files }),
  });
  return (await response.json()) as { outpost?: any; error?: string };
};

const exampleFiles = () =>
  Object.fromEntries(
    readdirSync(outpostDir)
      .filter((file) => file.endsWith(".ts"))
      .map((file) => [file, readFileSync(join(outpostDir, file), "utf8")]),
  );

test("evaluates an outpost's config in a loaded Worker", async () => {
  const { outpost, error } = await evaluate(exampleFiles());
  assert.equal(error, undefined);
  assert.deepEqual(outpost.channels.issues, {
    provider: "github",
    connection: "gh",
    scope: REPO,
  });
  assert.deepEqual(outpost.containers.dev.runtimes, ["claude", "droid"]);
  assert.equal(outpost.agents["droid-coder"]?.runtime, "droid");
  assert.equal(outpost.triggers["droid-mention"]?.agent, "droid-coder");
  assert.equal(outpost.agents.coder.runtime, "claude");
  assert.equal(outpost.triggers.mention.event, "issue_comment");
  assert.equal(outpost.triggers.mention.agent, "coder");
});

test("resolves imports between the config's own files", async () => {
  const { outpost, error } = await evaluate({
    "infra.ts": `import { Policy } from "@notation/factory-github";\nimport { id } from "./lib/ids.ts";\nnew Policy(id, { permissions: { contents: "read" } });`,
    "lib/ids.ts": `export const id: string = "read";`,
  });
  assert.equal(error, undefined);
  assert.equal(outpost.policies.read.provider, "github");
});

test("returns the config's error", async () => {
  const { error } = await evaluate({ "infra.ts": `throw new Error("bad config");` });
  assert.match(error!, /bad config/);
});

test("gives the config no network", async () => {
  const { error } = await evaluate({
    "infra.ts": `await fetch("https://example.com");`,
  });
  assert.ok(error);
});

test("refuses a hub-only export", async () => {
  const { error } = await evaluate({
    "infra.ts": `import { RandomKey } from "@notation/factory";\nnew RandomKey("k", { config: {} });`,
  });
  assert.match(error!, /RandomKey/);
});

const branch = async (trigger: string, payload: unknown) => {
  const response = await worker.fetch("http://deployer/", {
    method: "POST",
    body: JSON.stringify({ repo: REPO, files: exampleFiles(), trigger, payload }),
  });
  return (await response.json()) as { branch?: string | null; error?: string };
};

test("calls a trigger's worktree function with the event, as often as it's asked", async () => {
  assert.deepEqual(await branch("mention", { issue: { number: 5 } }), { branch: "issue-5" });
  assert.deepEqual(await branch("mention", { issue: { number: 6 } }), { branch: "issue-6" });
});

test("a trigger the config doesn't declare is an error", async () => {
  const { error } = await branch("missing", {});
  assert.match(error!, /no trigger missing/);
});

test("the queue retries a stopped job only for a fresh label delivery", async () => {
  const url = `http://deployer/jobs/${crypto.randomUUID()}`;
  const enqueue = async (number: number, delivery = `label-${number}`, action = "labeled") => {
    const response = await worker.fetch(url, {
      method: "POST",
      body: JSON.stringify({ repo: REPO, name: "resource", connection: "gh", issue: { number }, action, delivery }),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return response.json();
  };
  const outcomes = async (expected: number[]) => {
    const deadline = Date.now() + 15_000;
    let notices: number[] = [];
    while (Date.now() < deadline && notices.length < expected.length) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      notices = await (await worker.fetch(url)).json() as number[];
    }
    assert.deepEqual(notices, expected);
  };
  assert.equal(await enqueue(1), true);
  assert.equal(await enqueue(1), false);
  assert.equal(await enqueue(2), true);
  await outcomes([1, 2]);
  assert.equal(await enqueue(1), false);
  assert.equal(await enqueue(1, "late-open", "opened"), false);
  assert.equal(await enqueue(1, "retry"), true);
  await outcomes([1, 2, 1]);
  assert.equal(await enqueue(1, "retry"), false);
  assert.equal(await enqueue(1), false);
});

test("the queue persists a large job across alarms and removes all its parts", async () => {
  const url = `http://deployer/jobs/${crypto.randomUUID()}`;
  const request = {
    repo: REPO, name: "resource", connection: "gh", issue: { number: 3 },
    action: "opened", delivery: "large", container: { files: { content: "🍎".repeat(900_000) } },
  };
  const response = await worker.fetch(url, { method: "POST", body: JSON.stringify(request) });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(await response.json(), true);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const saved = await (await worker.fetch(url + "?storage")).json() as string[];
    if (!saved.some((key) => key.startsWith("pending/"))) {
      assert.equal(saved.some((key) => key.startsWith("part/")), false);
      assert.deepEqual(await (await worker.fetch(url)).json(), [3]);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail("The queue failed to finish the large job.");
});
