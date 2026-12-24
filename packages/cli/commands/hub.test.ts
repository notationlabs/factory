import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServesResult } from "@notation/factory/router";
import { chosenHub, findHub, type HubSources, operatorHub, parseSession } from "./hub.ts";

const REPO = "acme/web";

const result = (serves: boolean, containers = ["dev"]): ServesResult => ({ repo: REPO, serves, containers: serves ? containers : [] });

const sources = (overrides: Partial<HubSources>): HubSources & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    signedIn: [],
    ask: async (hub) => {
      asked.push(`ask ${hub}`);
      return result(true);
    },
    askSignedIn: async (hub) => {
      asked.push(`cached ${hub}`);
      return result(false);
    },
    ...overrides,
  };
};

test("--hub comes before hub in .factory/config.ts and the signed-in hubs", async () => {
  const s = sources({ flag: "https://flag.test/some/path", config: "https://config.test", signedIn: ["https://cached.test"] });
  assert.deepEqual(await findHub(REPO, s), { hub: "https://flag.test", containers: ["dev"] });
  assert.deepEqual(s.asked, ["ask https://flag.test"]);
});

test("hub in .factory/config.ts comes before the signed-in hubs", async () => {
  const s = sources({ config: "https://config.test", signedIn: ["https://cached.test"] });
  assert.equal((await findHub(REPO, s)).hub, "https://config.test");
  assert.deepEqual(s.asked, ["ask https://config.test"]);
});

test("a named hub that doesn't serve the repo is an error", async () => {
  const s = sources({ flag: "https://flag.test", ask: async () => result(false), signedIn: ["https://cached.test"] });
  await assert.rejects(findHub(REPO, s), /The hub at https:\/\/flag\.test doesn't serve acme\/web/);
});

test("without a named hub, the one signed-in hub that serves the repo is used", async () => {
  const s = sources({
    signedIn: ["https://a.test", "https://b.test", "https://down.test"],
    askSignedIn: async (hub) => {
      if (hub === "https://down.test") throw new Error("unreachable");
      return result(hub === "https://b.test", ["dev", "ci"]);
    },
  });
  assert.deepEqual(await findHub(REPO, s), { hub: "https://b.test", containers: ["dev", "ci"] });
});

test("no serving hub says to sign in", async () => {
  await assert.rejects(findHub(REPO, sources({ signedIn: ["https://a.test"] })), /factory infra sign-in <url>/);
  await assert.rejects(findHub(REPO, sources({})), /aren't signed in to any hub.*factory infra sign-in <url>/);
});

test("two serving hubs ask for --hub", async () => {
  const s = sources({ signedIn: ["https://a.test", "https://b.test"], askSignedIn: async () => result(true) });
  await assert.rejects(findHub(REPO, s), /https:\/\/a\.test, https:\/\/b\.test\. Pass --hub/);
});

test("a hub that isn't a URL is an error", async () => {
  await assert.rejects(findHub(REPO, sources({ flag: "router" })), /isn't a hub's URL/);
});

test("an operator command's hub is --hub, then the config file's, then the only hub signed in to", () => {
  const known = ["https://known.test"];
  assert.equal(operatorHub({ flag: "https://flag.test/path", config: "https://config.test", known }), "https://flag.test");
  assert.equal(operatorHub({ config: "https://config.test", known }), "https://config.test");
  assert.equal(operatorHub({ known }), "https://known.test");
  assert.throws(() => operatorHub({ known: [] }), /haven't signed in to any hub.*factory infra sign-in <url>/);
  assert.throws(() => operatorHub({ known: ["https://a.test", "https://b.test"] }), /https:\/\/a\.test, https:\/\/b\.test\. Pass --hub/);
});

test("a session is a bare ID or a session URL", () => {
  assert.deepEqual(parseSession("k7m2q9"), { id: "k7m2q9" });
  assert.deepEqual(parseSession("K7M2Q9"), { id: "k7m2q9" });
  assert.deepEqual(parseSession("https://router.test/s/k7m2q9"), { id: "k7m2q9", hub: "https://router.test" });
  assert.deepEqual(parseSession("http://localhost:8787/s/k7m2q9/"), { id: "k7m2q9", hub: "http://localhost:8787" });
  assert.throws(() => parseSession("https://router.test/admin/k7m2q9"), /isn't a session URL/);
  assert.throws(() => parseSession("https://router.test/s/"), /isn't a session URL/);
  assert.throws(() => parseSession("k7m/2q9"), /isn't a session ID/);
});

test("a session URL's hub is used only if it is --hub, hub in .factory/config.ts, or a hub signed in to before", () => {
  const none = { known: [] };
  assert.equal(chosenHub("https://flag.test", { ...none, flag: "https://flag.test/path" }), "https://flag.test");
  assert.equal(chosenHub("https://config.test", { ...none, config: "https://config.test" }), "https://config.test");
  assert.equal(chosenHub("https://known.test", { known: ["https://known.test"] }), "https://known.test");
  assert.throws(
    () => chosenHub("https://evil.test", { flag: "https://flag.test", known: ["https://known.test"] }),
    /names the hub https:\/\/evil\.test, which you haven't signed in to.*run `factory infra sign-in https:\/\/evil\.test`/,
  );
});
