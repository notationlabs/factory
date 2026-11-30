import { SERVICE_HEADERS } from "@notation/factory/router";
import type { Fetcher } from "./types.ts";

/** Where services' hosts end: a container reaches the service `drafts` at `drafts.factory`. */
export const SERVICE_SUFFIX = ".factory";

/** The router Worker's binding of the service `name`, such as `SERVICE_DRAFTS`. */
export const serviceBinding = (name: string) => `SERVICE_${name.toUpperCase().replaceAll("-", "_")}`;

/**
 * `request` with `SERVICE_HEADERS` set to the repo and container. It drops
 * every `x-factory-*` header first, so a container can't name another sender.
 */
export const fromSender = (request: Request, repo: string, container: string) => {
  const headers = new Headers(request.headers);
  for (const key of [...headers.keys()]) if (key.startsWith("x-factory-")) headers.delete(key);
  headers.set(SERVICE_HEADERS.repo, repo);
  headers.set(SERVICE_HEADERS.container, container);
  return new Request(request, { headers });
};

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
