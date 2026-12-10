import assert from "node:assert/strict";
import { test } from "node:test";
import { forgetMemberships, MEMBERSHIP_TTL_MS, repoRole } from "./membership.ts";
import { githubRetry } from "./repos.ts";

githubRetry.delays = [0, 0];

/** Runs `body` with GitHub's collaborator permission API answering `role`, and counts the calls. */
const withRole = async (role: () => string, body: (calls: () => number) => Promise<void>) => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  forgetMemberships();
  globalThis.fetch = (async () => {
    calls++;
    const permission = role();
    return permission === "fail" ? new Response("down", { status: 500 }) : Response.json({ permission });
  }) as typeof fetch;
  try {
    await body(() => calls);
  } finally {
    globalThis.fetch = realFetch;
  }
};

test("a person's role on a repo is kept for a minute, without case", async () => {
  let role = "write";
  await withRole(() => role, async (calls) => {
    const token = async () => "t";
    assert.equal(await repoRole(token, "acme/api", "carol", 0), "write");
    role = "read";
    assert.equal(await repoRole(token, "Acme/API", "Carol", MEMBERSHIP_TTL_MS - 1), "write");
    assert.equal(calls(), 1);
    assert.equal(await repoRole(token, "acme/api", "carol", MEMBERSHIP_TTL_MS), "read");
    assert.equal(calls(), 2);
  });
});

test("an answer that fails isn't kept", async () => {
  let role = "fail";
  await withRole(() => role, async () => {
    const token = async () => "t";
    await assert.rejects(repoRole(token, "acme/api", "carol", 0));
    role = "write";
    assert.equal(await repoRole(token, "acme/api", "carol", 1), "write");
  });
});
