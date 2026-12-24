import { WorkerEntrypoint } from "cloudflare:workers";
import type { PolicyTokenRequest } from "@notation/factory/router";
import { tokenProvider } from "factory:token-provider";
import { context, type Env } from "./context.ts";

/** One token provider, which the router calls over its service binding. */
export default class TokenProviderWorker extends WorkerEntrypoint<Env> {
  // Cloudflare refuses a Worker whose default export has no event handler,
  // and RPC methods don't count as one.
  fetch() {
    return new Response("not found", { status: 404 });
  }

  token(request: PolicyTokenRequest) {
    return tokenProvider(context(this.env)).token(request);
  }

  async checkToken(request: PolicyTokenRequest) {
    return tokenProvider(context(this.env)).checkToken?.(request);
  }
}
