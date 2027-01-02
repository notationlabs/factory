import { SERVICE_HEADERS } from "@notation/factory/router";
import type { Fetcher } from "./types.ts";

/** Where services' hosts end: a container reaches the service `drafts` at `drafts.factory`. */
export const SERVICE_SUFFIX = ".factory";

/** The router Worker's binding of the service `name`, such as `SERVICE_DRAFTS`. */
export const serviceBinding = (name: string) => `SERVICE_${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * `request` with `SERVICE_HEADERS` set to the sender. It drops
 * every `x-factory-*` header first, so a container can't name another sender.
 */
export const fromSender = (request: Request, repo: string, container: string, conversation?: string) => {
  const headers = new Headers(request.headers);
  for (const key of [...headers.keys()]) if (key.startsWith("x-factory-")) headers.delete(key);
  headers.set(SERVICE_HEADERS.repo, repo);
  headers.set(SERVICE_HEADERS.container, container);
  if (conversation) headers.set(SERVICE_HEADERS.conversation, conversation);
  return new Request(request, { headers });
};

/**
 * The conversations of the runs that an instance took, by run id, and of the
 * sessions that someone resumed in it, by `lease:<lease>`. `at` is when it
 * took the run or the connection. `timeoutMs` is the run's time limit, if it
 * has one. Records from before version 0.24 have no `agent`.
 */
export type RunConversations = Record<string, { conversation: string; agent?: string; at: number; timeoutMs?: number }>;

/** How long an instance remembers a run's conversation, in addition to the run's time limit. */
const RUN_CONVERSATION_MS = 7 * 24 * 60 * 60 * 1000;

/** `runs` with a new run, and without the old ones. */
export const noteRun = (runs: RunConversations, run: { id: string; conversation: { id: string }; agent: { id: string }; timeoutMs?: number }, now = Date.now()): RunConversations => ({
  ...Object.fromEntries(Object.entries(runs).filter(([, { at, timeoutMs = 0 }]) => now - at < RUN_CONVERSATION_MS + timeoutMs)),
  [run.id]: { conversation: run.conversation.id, agent: run.agent.id, at: now, ...(run.timeoutMs && { timeoutMs: run.timeoutMs }) },
});

/**
 * The conversation of the run that has the instance's worktree. The runner
 * only names runs by id, so the container can't name a conversation that it
 * got no run for.
 */
export const runningConversation = (runs: RunConversations, running: string[] = []) => {
  const conversations = new Set(running.flatMap((id) => (id.startsWith("lease:") ? [] : (runs[id]?.conversation ?? []))));
  return conversations.size === 1 ? [...conversations][0] : undefined;
};

/** The router Worker's binding of the key that signs events for the service `name`, such as `EVENTS_KEY_DRAFTS`. */
export const eventsKeyBinding = (name: string) => `EVENTS_KEY_${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * Forwards a request to `<name>.factory` to the binding `serviceBinding(name)`,
 * as it is. It answers 404 when `env` has no such binding.
 */
export const forwardToService = async (request: Request, env: Record<string, unknown>) => {
  const { hostname } = new URL(request.url);
  const target = env[serviceBinding(hostname.slice(0, -SERVICE_SUFFIX.length))] as Partial<Fetcher> | undefined;
  if (typeof target?.fetch !== "function") return new Response(`The hub has no service at ${hostname}.`, { status: 404 });
  return target.fetch(request);
};
