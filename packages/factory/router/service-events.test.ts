import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTry, settled, type DeliveryRecord } from "./deliveries.ts";
import { endedEvents, readServiceEvent, sendEvents, type RemoteService, SERVICE_EVENT_HEADER, type ServiceEvent, serviceEventRequest } from "./service-events.ts";

const event: ServiceEvent = { id: "d1", type: "conversation.ended", repo: "acme/api", conversation: "github:acme/api#42" };

test("a service reads an event only if the router signed it with the service's key a short time ago", async () => {
  const request = await serviceEventRequest("drafts", "key", event);
  assert.equal(request.url, "http://drafts.factory/");
  assert.deepEqual(await readServiceEvent(request, "key"), event);
  assert.deepEqual(await readServiceEvent(request, { get: async () => "key" }), event);
  assert.equal(await readServiceEvent(request, "other"), undefined);
  assert.equal(await readServiceEvent(request, "key", Date.now() + 6 * 60 * 1000), undefined);

  const header = request.headers.get(SERVICE_EVENT_HEADER)!;
  const changed = new Request(request.url, { method: "POST", headers: { [SERVICE_EVENT_HEADER]: header }, body: "{}" });
  assert.equal(await readServiceEvent(changed, "key"), undefined);
  assert.equal(await readServiceEvent(new Request("http://drafts.factory/", { method: "POST", headers: { [SERVICE_EVENT_HEADER]: "x" } }), "key"), undefined);
});

test("a request without an event keeps its body for the service", async () => {
  const request = new Request("http://drafts.factory/a", { method: "PUT", body: "hi" });
  assert.equal(await readServiceEvent(request, "key"), undefined);
  assert.equal(await request.text(), "hi");
});

test("an event is sent again until the service takes it, and fails after about a day", async () => {
  const seen: (ServiceEvent | undefined)[] = [];
  let status = 503;
  const service: RemoteService = {
    key: async () => "key",
    fetch: async (request) => (seen.push(await readServiceEvent(request, "key")), new Response(null, { status })),
  };
  const events = endedEvents({ services: { drafts: { binding: "B", key: "K" } } }, "d1", "acme/api", "github:acme/api#42");
  const record: DeliveryRecord = {
    id: "d1:events",
    connection: "github/gh",
    delivery: { id: "d1", scope: "acme/api", repo: "acme/api", event: "issues", data: {}, payload: {} },
    origin: "https://router.test",
    received: 0,
    dispatches: [],
    events,
  };
  let now = 1000;
  await sendEvents(events, () => service, now);
  assert.equal(nextTry(record, now), now + 60_000);
  await sendEvents(events, () => service, now + 1);
  assert.equal(seen.length, 1, "it isn't due yet");

  const failing = structuredClone(record);
  for (let at: number | undefined = now; at !== undefined; at = nextTry(failing, at)) await sendEvents(failing.events!, () => service, (now = at));
  assert.equal(failing.events![0]!.state, "failed");
  assert.ok(now > 20 * 60 * 60 * 1000);

  status = 204;
  await sendEvents(events, () => service, nextTry(record, 0)!);
  assert.equal(events[0]!.state, "sent");
  assert.ok(settled(record));
  assert.deepEqual(new Set(seen.map((e) => e?.id)), new Set(["d1"]));
});
