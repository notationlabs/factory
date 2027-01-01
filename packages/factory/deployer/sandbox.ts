import { WorkerEntrypoint } from "cloudflare:workers";
import { WorkflowService } from "@notation/durable/cloudflare";
import { collectResourceGraph } from "@notation/resource";

type Delivery = { durableStartDelivery(request: unknown, connection: unknown): Promise<void> };
type DeliveryClass = new (ctx: any, env: any) => Delivery;

const serviceOf = async (load: () => Promise<unknown>, job: string) => {
  const graph = await collectResourceGraph(async () => {
    await load();
  });
  const group = graph.resourceGroups.find((each) => each.type === "factory/Job" && each.id === job);
  if (!group?.config.durable) throw new Error(`.factory/infra.ts declares no job ${job} with a durable workflow`);
  return class extends WorkflowService({ router: { repo: group.config.durable } as any }) {} as unknown as DeliveryClass;
};

/**
 * Runs the workflow of a job in an isolate of its own. The repo's code shares the isolate, so it can take the connection
 * that comes with the delivery. The connection reaches only this delivery of the job's own instance of Durable. The
 * config loads with the first delivery, since Workers refuse calls such as `crypto.randomUUID` before that.
 */
export const jobSandbox = (load: () => Promise<unknown>, job: string): DeliveryClass =>
  class Workflows extends WorkerEntrypoint {
    async durableStartDelivery(request: unknown, connection: unknown) {
      const Service = await serviceOf(load, job);
      const { ctx, env } = this as unknown as { ctx: unknown; env: unknown };
      return new Service(ctx, env).durableStartDelivery(request, connection);
    }
  };
