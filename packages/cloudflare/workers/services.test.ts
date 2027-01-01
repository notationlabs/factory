import assert from "node:assert/strict";
import { test } from "node:test";
import { isServiceName } from "@notation/factory";
import { forwardToService, fromSender, noteRun, runningConversation, serviceBinding } from "./services.ts";

test("a request from a container names its repo and container, and loses the x-factory headers it sent", async () => {
  const request = fromSender(
    new Request("http://drafts.factory/a/index.html", {
      method: "PUT",
      headers: { "x-factory-repo": "acme/other", "X-Factory-Anything": "1", "content-type": "text/html" },
      body: "<p>hi</p>",
    }),
    "acme/api",
    "dev",
  );
  assert.equal(request.headers.get("x-factory-repo"), "acme/api");
  assert.equal(request.headers.get("x-factory-container"), "dev");
  assert.equal(request.headers.get("x-factory-anything"), null);
  assert.equal(request.headers.get("content-type"), "text/html");
  assert.equal(request.method, "PUT");
  assert.equal(request.url, "http://drafts.factory/a/index.html");
  assert.equal(await request.text(), "<p>hi</p>");
});

test("a request names the conversation of the run that has the worktree, and a container can't name another", async () => {
  const taken = (id: string, conversation: string, at = Date.now()) => ({ id, conversation: { id: conversation }, agent: { id: "coder" }, at });
  let runs = noteRun({}, taken("old", "github:acme/api#1"), Date.now() - 8 * 24 * 60 * 60 * 1000);
  for (const run of [taken("r1", "github:acme/api#42"), taken("r2", "github:acme/api#43")]) runs = noteRun(runs, run);
  assert.deepEqual(Object.keys(runs), ["r1", "r2"]);
  assert.equal(runs.r2!.agent, "coder");
  const long = { ...taken("r3", "github:acme/api#45"), timeoutMs: 200 * 60 * 60_000 };
  assert.deepEqual(Object.keys(noteRun(noteRun(runs, long), taken("r4", "github:acme/api#46"), Date.now() + 8 * 24 * 60 * 60_000)), ["r3", "r4"]);
  assert.equal(runningConversation(runs, ["r2"]), "github:acme/api#43");
  assert.equal(runningConversation(runs, ["unknown"]), undefined);
  assert.equal(runningConversation(runs, []), undefined);
  assert.equal(runningConversation(noteRun(runs, taken("lease:l1", "github:acme/api#44")), ["lease:l1"]), undefined);
  assert.equal(runningConversation(runs, ["r1", "r2"]), undefined);

  const forged = () => new Request("http://drafts.factory/", { headers: { "x-factory-conversation": "github:acme/other#1", "x-factory-event": "1.a" } });
  const sent = fromSender(forged(), "acme/api", "dev", "github:acme/api#43");
  assert.equal(sent.headers.get("x-factory-conversation"), "github:acme/api#43");
  assert.equal(sent.headers.get("x-factory-event"), null);
  assert.equal(fromSender(forged(), "acme/api", "dev").headers.get("x-factory-conversation"), null);
});

test("the router forwards a request to the binding of the service its host names", async () => {
  const seen: string[] = [];
  const env = {
    SERVICE_DRAFTS: { fetch: async (request: Request) => (seen.push(request.url), new Response("drafts")) },
    SERVICE_MY_NOTES: { fetch: async () => new Response("notes") },
  };
  const response = await forwardToService(new Request("http://drafts.factory/x"), env);
  assert.equal(await response.text(), "drafts");
  assert.deepEqual(seen, ["http://drafts.factory/x"]);
  assert.equal(await (await forwardToService(new Request("http://my-notes.factory/"), env)).text(), "notes");
});

test("the router answers 404 for a service the hub doesn't have", async () => {
  const env = { SERVICE_DRAFTS: { fetch: async () => new Response("drafts") } };
  const response = await forwardToService(new Request("http://notes.factory/"), env);
  assert.equal(response.status, 404);
});

test("the router answers 404 when a service's binding name holds something other than a Worker", async () => {
  const env = { SERVICE_FOO: { get: async () => "" } };
  const response = await forwardToService(new Request("http://foo.factory/"), env);
  assert.equal(response.status, 404);
});

test("a service's binding is SERVICE_ and its name in capitals, with underscores for hyphens", () => {
  assert.equal(serviceBinding("drafts"), "SERVICE_DRAFTS");
  assert.equal(serviceBinding("my-notes-2"), "SERVICE_MY_NOTES_2");
});

test("a service's name is a lowercase DNS label that isn't state or runner", () => {
  for (const name of ["drafts", "a", "my-notes", "x1"]) assert.equal(isServiceName(name), true, name);
  for (const name of ["state", "runner", "Drafts", "-a", "a-", "a.b", "a_b", "", "a".repeat(64)]) {
    assert.equal(isServiceName(name), false, name);
  }
});
