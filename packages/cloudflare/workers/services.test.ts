import assert from "node:assert/strict";
import { test } from "node:test";
import { isServiceName } from "@notation/factory";
import { forwardToService, fromSender, serviceBinding } from "./services.ts";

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
