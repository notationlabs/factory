import assert from "node:assert/strict";
import { test } from "node:test";
import { HubError } from "./operator.ts";
import { installationPage, waitUntilDropped } from "./uninstall.ts";

const answer = (serves: boolean) => ({ repo: "acme/api", serves, containers: [] });

test("uninstall waits through the hub's errors until the hub no longer serves the repo", async () => {
  const answers = [
    () => answer(true),
    () => {
      throw new HubError("the hub couldn't check alice's roles", 502);
    },
    () => answer(false),
  ];
  assert.equal(await waitUntilDropped(async () => answers.shift()!(), { poll: 0 }), true);
  assert.equal(answers.length, 0);
});

test("uninstall stops when the hub refuses the session, and when the wait runs out", async () => {
  await assert.rejects(waitUntilDropped(async () => { throw new HubError("sign in", 401); }, { poll: 0 }), /sign in/);
  assert.equal(await waitUntilDropped(async () => answer(true), { poll: 1, wait: 5 }), false);
});

test("the App's page is its installation's settings for an org's owner, and the App's account list for anyone else", async () => {
  const org = { login: "acme", type: "Organization" };
  const page = "https://github.com/organizations/acme/settings/installations/7";
  const get = async () => ({ installations: [{ app_slug: "factory", html_url: page }] }) as never;
  assert.equal(await installationPage("factory", org, get), page);
  const list = "https://github.com/apps/factory/installations/new";
  assert.equal(await installationPage("factory", org, async () => { throw new Error("403"); }), list);
  assert.equal(await installationPage("factory", { login: "alice", type: "User" }, get), list);
});
