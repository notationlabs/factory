import type { RouterConfig } from "../contracts/router.ts";
import { hmacHex, timingSafeEqual } from "./keys.ts";

/** What the router tells a service. `id` stays the same when the router sends the event again. */
export type ServiceEvent = {
  id: string;
  /** The conversation ended, such as when its issue or pull request closed. It can go on later, if someone reopens the issue. */
  type: "conversation.ended";
  repo: string;
  /** The conversation's id, as `SERVICE_HEADERS.conversation` names it. */
  conversation: string;
};

/** A service as the router calls it. */
export type RemoteService = {
  fetch(request: Request): Promise<Response>;
  /** The key that signs the service's events. */
  key(): Promise<string>;
};

/** An event that the router saved for a service, which it sends at `next`, or at once without it. */
export type EventDispatch = {
  service: string;
  event: ServiceEvent;
  state: "pending" | "sent" | "failed";
  tries: number;
  next?: number;
};

/** The header of a request that carries an event: `<time in milliseconds>.<signature>`. */
export const SERVICE_EVENT_HEADER = "x-factory-event";

/** How far an event's time may be from the service's clock. */
const EVENT_MAX_SKEW_MS = 5 * 60 * 1000;

/** How long a service may take to answer an event. */
const EVENT_TIMEOUT_MS = 30 * 1000;

const MINUTE = 60 * 1000;

/** How long the router waits after each failed try before it sends the event again, for about a day in all. */
const EVENT_RETRIES_MS = [1, 5, 30, 120, 360, 900].map((minutes) => minutes * MINUTE);

const signature = (key: string, at: string | number, body: string) => hmacHex(key, `event:${at}:${body}`);

/** The request that carries `event` to the service `name`. */
export const serviceEventRequest = async (name: string, key: string, event: ServiceEvent, at = Date.now()) => {
  const body = JSON.stringify(event);
  return new Request(`http://${name}.factory/`, {
    method: "POST",
    headers: { "content-type": "application/json", [SERVICE_EVENT_HEADER]: `${at}.${await signature(key, at, body)}` },
    body,
  });
};

/**
 * The event that `request` carries, or undefined if it carries none that the
 * router signed with `key` in the last 5 minutes. A container's request
 * never has one, so a service calls this first and then handles the request
 * as a container's. `key` can be a Cloudflare Secrets Store binding.
 */
export const readServiceEvent = async (
  request: Request,
  key: string | { get(): Promise<string> },
  now = Date.now(),
): Promise<ServiceEvent | undefined> => {
  const [at, signed] = request.headers.get(SERVICE_EVENT_HEADER)?.split(".") ?? [];
  if (!at || !signed || !(Math.abs(now - Number(at)) <= EVENT_MAX_SKEW_MS)) return undefined;
  const body = await request.clone().text();
  const expected = await signature(typeof key === "string" ? key : await key.get(), at, body);
  return timingSafeEqual(signed, expected) ? (JSON.parse(body) as ServiceEvent) : undefined;
};

/** The events that tell each of the hub's services that asked for them that `conversation` ended. */
export const endedEvents = (config: Partial<RouterConfig>, id: string, repo: string, conversation: string): EventDispatch[] =>
  Object.keys(config.services ?? {}).map((service) => ({
    service,
    event: { id, type: "conversation.ended", repo, conversation },
    state: "pending",
    tries: 0,
  }));

/** Sends the events that are due, and sets when to send each one that fails again. An event fails for good after the last of `EVENT_RETRIES_MS`. */
export const sendEvents = async (
  events: EventDispatch[],
  service: (name: string) => RemoteService | undefined,
  now: number,
) => {
  const due = events.filter((e) => e.state === "pending" && (e.next ?? 0) <= now);
  await Promise.all(
    due.map(async (e) => {
      try {
        const remote = service(e.service);
        if (!remote) throw new Error("The hub no longer has the service, or it no longer asks for events.");
        const request = await serviceEventRequest(e.service, await remote.key(), e.event);
        const response = await remote.fetch(new Request(request, { signal: AbortSignal.timeout(EVENT_TIMEOUT_MS) }));
        await response.body?.cancel();
        if (!response.ok) throw new Error(`The service answered ${response.status}.`);
        e.state = "sent";
        delete e.next;
      } catch (error) {
        const wait = EVENT_RETRIES_MS[e.tries++];
        if (wait === undefined) e.state = "failed";
        else e.next = now + wait;
        const reason = error instanceof Error ? error.message : String(error);
        console.error(JSON.stringify({ service: e.service, event: e.event.id, state: e.state, tries: e.tries, error: reason }));
      }
    }),
  );
};
