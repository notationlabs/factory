import { randomUUID } from "node:crypto";
import { type BaseResource, type OutputRef, ResourceGroup } from "@notation/resource";
import type { CodeHost } from "@notation/factory";
import {
  bindingName,
  isServiceName,
  RandomKey,
  type RandomKeyInstance,
  RecordedKey,
  RouterSync,
  type Router as RouterContract,
  type RouterChannelOptions,
  type RouterTokenProviderOptions,
  scopedName,
  type VaultSecret,
} from "@notation/factory";
import { kvJson, type KVJsonGroup } from "@notation/cloudflare/kv";
import { kv, r2 } from "@notation/cloudflare/resources";
import {
  $durableObject,
  addBindings,
  type Bindings,
  type Worker,
  worker,
  workerLoader,
} from "@notation/cloudflare/workers";
import {
  ROUTER_CONFIG_KEY,
  RouterConfigSchema,
} from "../lib/router-config.ts";
import { eventsKeyBinding, serviceBinding } from "../workers/services.ts";
import type { PrivateWorker } from "./service.ts";
import { KV_BINDING, R2_BINDING } from "./bindings.ts";
import { COMPATIBILITY_DATE, workerBundle } from "./code.ts";
import {
  assertCloudflareSecret,
  CloudflareSecret,
  type Vault,
} from "./vault.ts";

export type RouterOptions = { vault: Vault };

/** A Worker id from `parts`: lowercase letters, digits and single hyphens. */
const workerId = (...parts: string[]) =>
  parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

/**
 * `new cloudflare.Router(...)`: a Worker, the hub's KV namespace and R2
 * bucket, and the KV entry its config is contributed to. It generates the
 * root key and the sync key, and keeps both in the vault's store. Each
 * connection's channel is a Worker of its own, which the router binds as a
 * service, and so is each token provider and hub service. The router's `ServiceGateway`
 * entrypoint forwards outposts' requests to the hub's services.
 */
export class Router extends ResourceGroup implements RouterContract {
  readonly vault: Vault;
  readonly rootKeyValue: RandomKeyInstance;
  readonly rootKey: CloudflareSecret;
  readonly syncKey: CloudflareSecret;
  codeHost?: CodeHost;
  readonly kv: kv.KVNamespaceInstance;
  readonly bucket: r2.R2BucketInstance;
  readonly worker: Worker & { readonly scriptName: OutputRef<string> };
  readonly url: OutputRef<string>;
  readonly store: KVJsonGroup<typeof RouterConfigSchema>;
  /**
   * Calls the router's `/sync` at the end of each deploy, which deploys every
   * repo again. A part of the hub that those deploys read makes the sync
   * depend on it, with `dependOn`.
   */
  readonly sync: BaseResource;
  /** The bundle of each provider's channel, which its connections share. */
  readonly #channelBundles = new Map<
    string,
    { module: string; bundle: ReturnType<typeof workerBundle> }
  >();

  readonly #serviceNames: string[] = [];

  /**
   * The names of the hub's services that are declared so far.
   * @internal
   */
  get serviceNames(): readonly string[] {
    return this.#serviceNames;
  }

  constructor(id: string, { vault }: RouterOptions) {
    super("cloudflare/Router", id);
    this.vault = vault;

    this.rootKeyValue = this.add(
      new RandomKey(`${id}-root-key`, { config: { Bytes: 32 } }),
    );
    this.rootKey = vault.secret({
      id: `${id}-root-key`,
      value: this.rootKeyValue.credentials.Value,
    });
    // Deploy signs every sync with this key. State records it, so that
    // deploy has it on every run without rotating the root key.
    const syncKeyValue = this.add(
      new RecordedKey(`${id}-sync-key`, { config: { Bytes: 32 } }),
    );
    this.syncKey = new CloudflareSecret(
      { id: `${id}-sync-key`, value: syncKeyValue.outputRef("Value") },
      vault.store,
    );

    this.kv = this.add(
      new kv.KVNamespace(`${id}-kv`, {
        config: { Title: scopedName(id, 512) },
      }),
    );
    this.bucket = this.add(
      new r2.R2Bucket(`${id}-bucket`, {
        config: {
          BucketName: scopedName(workerId(id), 64),
          Jurisdiction: "default",
          StorageClass: "Standard",
        },
      }),
    );

    const router = worker({
      id: workerId(id),
      compatibilityDate: COMPATIBILITY_DATE,
      code: workerBundle(`${id}-router`, "router"),
      observability: { enabled: true },
      bindings: () => ({
        [KV_BINDING]: this.kv,
        [R2_BINDING]: this.bucket,
        // Saves each delivery, and retries its dispatch. The class is a
        // stand-in: Notation reads only its name, and the router's bundle
        // exports the real one.
        JOBS: $durableObject({ id: `${id}-jobs`, class: class JobQueue {} }),
        // The jobs with a durable workflow. The loader runs each delivery of a repo's workflow in an isolate with no network.
        JOB_HUBS: $durableObject({ id: `${id}-job-hubs`, class: class JobHub {} }),
        JOB_INSTANCES: $durableObject({ id: `${id}-job-instances`, class: class JobInstance {} }),
        LOADER: workerLoader(),
        INBOX: $durableObject({ id: `${id}-inbox`, class: class DeliveryInbox {} }),
        // Deploys each repo without a request's time limit, and retries a
        // deploy that fails.
        REPO_SYNC: $durableObject({ id: `${id}-repo-sync`, class: class RepoSync {} }),
        FACTORY_ROOT_KEY: this.rootKey.secret,
        FACTORY_SYNC_KEY: this.syncKey.secret,
      }),
    });
    this.worker = router;
    this.url = router.url;

    this.store = this.add(
      kvJson({
        id: `${id}-config`,
        namespace: this.kv,
        key: ROUTER_CONFIG_KEY,
        schema: RouterConfigSchema,
        // A hub with no connections and no operator auth contributes nothing.
        value: {},
      }),
    );

    this.sync = this.add(
      new RouterSync(`${id}-sync`, {
        config: {
          Url: this.url,
          Config: this.store.value
            .outputRef("Value")
            .map((value) => JSON.stringify(value)),
          SyncKey: syncKeyValue.outputRef("Value"),
          DeployId: randomUUID(),
        },
      }),
    );
  }

  bind(secret: VaultSecret, name = bindingName(secret.id)): string {
    assertCloudflareSecret(secret);
    addBindings(this.worker, { [name]: secret.secret });
    return name;
  }

  /**
   * Runs the connection's channel as a Worker with no URL, which binds the
   * channel's secrets and values under their own names. The router binds
   * it as `CHANNEL_<connection>`.
   */
  channel({ connection, module, secrets = {}, values = {} }: RouterChannelOptions) {
    const provider = connection.split("/")[0]!;
    const code = this.#channelBundle(provider, module);
    const name = `CHANNEL_${bindingName(connection)}`;
    this.#privateWorker(name, workerId(this.id, connection), code, secrets, values);
    this.store.contribute({ connections: { [connection]: { channel: name } } });
  }

  /** Runs the token provider as a Worker with no URL, which the router binds as `TOKENS_<provider>`. */
  tokenProvider({ provider, module, secrets = {}, values = {} }: RouterTokenProviderOptions) {
    const id = workerId(this.id, "tokens", provider);
    const code = workerBundle(id, "token-provider", {
      "factory:token-provider": `export { tokenProvider } from ${JSON.stringify(module)};`,
    });
    const binding = `TOKENS_${bindingName(provider)}`;
    this.#privateWorker(binding, id, code, secrets, values);
    this.store.contribute({ tokenProviders: { [provider]: { binding } } });
  }

  /** Declares a Worker with no URL that has `secrets` and `values` bound under their own names, and binds it to the router as `binding`. */
  #privateWorker(
    binding: string,
    id: string,
    code: ReturnType<typeof workerBundle>,
    secrets: Record<string, VaultSecret>,
    values: NonNullable<RouterChannelOptions["values"]>,
  ) {
    const bindings: Bindings = { ...values };
    for (const [name, secret] of Object.entries(secrets)) {
      assertCloudflareSecret(secret);
      bindings[name] = secret.secret;
    }
    const declared = worker({
      id,
      compatibilityDate: COMPATIBILITY_DATE,
      code,
      url: false,
      observability: { enabled: true },
      bindings: () => bindings,
    });
    addBindings(this.worker, { [binding]: declared });
  }

  /**
   * Binds a hub service's Worker as `SERVICE_<name>`, which the router's
   * `ServiceGateway` forwards `<name>.factory` to. Declare a service with
   * `new cloudflare.Service`, which refuses a duplicate name. With
   * `eventsKey`, the router sends the service events signed with it.
   * @internal
   */
  service(name: string, worker: PrivateWorker, eventsKey?: VaultSecret) {
    if (!isServiceName(name)) {
      throw new Error(
        `The service name ${JSON.stringify(name)} isn't a lowercase DNS label, or is one that Factory uses (state, runner).`,
      );
    }
    addBindings(this.worker, { [serviceBinding(name)]: worker });
    this.#serviceNames.push(name);
    if (eventsKey) {
      const key = this.bind(eventsKey, eventsKeyBinding(name));
      this.store.contribute({ services: { [name]: { binding: serviceBinding(name), key } } });
    }
  }

  #channelBundle(provider: string, module: string) {
    const existing = this.#channelBundles.get(provider);
    if (existing) {
      if (existing.module !== module) {
        throw new Error(
          `The router ${this.id} runs the ${provider} channel from ${existing.module}, so it can't also run one from ${module}.`,
        );
      }
      return existing.bundle;
    }
    const bundle = workerBundle(`${this.id}-channel-${provider}`, "channel", {
      "factory:channel": `export { channel } from ${JSON.stringify(module)};`,
    });
    this.#channelBundles.set(provider, { module, bundle });
    return bundle;
  }
}
