import { WorkerEntrypoint } from "cloudflare:workers";
import { approveBuild } from "./approve-build.ts";
import { handle } from "@notation/factory/router";
import { type RouterEnv, routerStore } from "./router-store.ts";
import { forwardToService } from "./services.ts";
import { lifecyclePath, type LifecycleRequest, verifyLifecycle } from "../lib/outpost-workers.ts";

type Context = { waitUntil(task: Promise<unknown>): void };

export default {
  async fetch(request: Request, env: RouterEnv, ctx: Context) {
    const url = new URL(request.url);
    if (url.pathname === "/_factory/publish" && request.method === "POST" && env.FACTORY_DEPLOYER) {
      return approveBuild(request, env.FACTORY_DEPLOYER);
    }
    if (url.pathname === lifecyclePath) {
      if (request.method !== "POST" || !env.FACTORY_SYNC_KEY || !env.FACTORY_DEPLOYER) return new Response(null, { status: 404 });
      const command = await request.json().catch(() => undefined) as LifecycleRequest | undefined;
      if (!command || !await verifyLifecycle(await env.FACTORY_SYNC_KEY.get(), url.origin, command)) {
        return new Response(null, { status: 403 });
      }
      try {
        return Response.json(await env.FACTORY_DEPLOYER.outpostLifecycle(command));
      } catch (error) {
        return new Response(error instanceof Error ? error.message : "Outpost operation failed.", { status: 500 });
      }
    }
    return handle(request, await routerStore(env, (task) => ctx.waitUntil(task)));
  },
};

/**
 * Takes outpost Workers' requests to the hub's services, over their service
 * bindings, and forwards each to the router's binding of its service. Only a
 * binding reaches it, so it trusts the sender headers that the outpost set.
 */
export class ServiceGateway extends WorkerEntrypoint<RouterEnv> {
  async fetch(request: Request) {
    return forwardToService(request, this.env);
  }
}

export { DeliveryInbox } from "./inbox.ts";
export { RepoSync } from "./repo-sync.ts";
