import { WorkerEntrypoint } from "cloudflare:workers";
import { handle } from "@notation/factory/router";
import { connectWorld } from "./durable-jobs.ts";
import { type RouterEnv, routerStore } from "./router-store.ts";
import { routerWorld } from "./router-world.ts";
import { forwardToService } from "./services.ts";

connectWorld(routerWorld);

type Context = { waitUntil(task: Promise<unknown>): void };

export default {
  async fetch(request: Request, env: RouterEnv, ctx: Context) {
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
export { JobQueue } from "./job-queue.ts";
export { DispatcherConnection, InstanceWorkflows, JobHub, JobInstance, JobUsage } from "./durable-jobs.ts";
