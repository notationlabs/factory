import { ResourceGroup } from "@notation/resource";
import { RandomKey, type Service as ServiceContract } from "@notation/factory";
import { addBindings, type Worker } from "@notation/cloudflare/workers";
import type { Router } from "./router.ts";
import { assertCloudflareSecret } from "./vault.ts";

/** A Worker with no public URL, such as `worker({ ..., url: false })`. */
export type PrivateWorker = Worker & { readonly url?: never };

export type ServiceOptions = {
  router: Router;
  worker: PrivateWorker;
  /**
   * Whether the router tells the service when a conversation ends. The
   * Worker reads each event with
   * `readServiceEvent(request, env.FACTORY_EVENTS_KEY)`.
   */
  events?: boolean;
};

/** The Worker's binding of the key that signs its events. */
const EVENTS_KEY = "FACTORY_EVENTS_KEY";

/**
 * `new cloudflare.Service(name, ...)`: a hub service that `worker` runs.
 * The router binds the Worker, and every container on the hub reaches it at
 * `http://<name>.factory`. The Worker gets each request with
 * `SERVICE_HEADERS`, which the outpost sets.
 */
export class Service extends ResourceGroup implements ServiceContract {
  readonly name: string;

  constructor(name: string, { router, worker, events = false }: ServiceOptions) {
    super("cloudflare/Service", name);
    this.name = name;
    if (!events) {
      router.service(name, worker);
      return;
    }
    const id = `${name}-events-key`;
    const value = this.add(new RandomKey(id, { config: { Bytes: 32 } }));
    const key = router.vault.secret({ id, value: value.credentials.Value });
    assertCloudflareSecret(key);
    router.service(name, worker, key);
    addBindings(worker, { [EVENTS_KEY]: key.secret });
  }
}
