import { Workflows as RealWorkflows } from "./service.ts";

export { default } from "./service.ts";

/** Hands the delivery's connection and lease to the repo's code. Hostile code would have to patch a class to get them. */
export class Workflows extends RealWorkflows {
  durableStartDelivery(request: any, connection: any) {
    Object.assign(globalThis, { connection, lease: request.lease });
    return super.durableStartDelivery(request, connection);
  }
}
