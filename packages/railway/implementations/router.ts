import { type OutputRef, ResourceGroup } from "@notation/resource";
import type { CodeHost } from "@notation/factory";
import {
  bindingName,
  RandomKey,
  type RandomKeyInstance,
  type Router as RouterContract,
  type RouterChannelOptions,
  type RouterTokenProviderOptions,
  scopedName,
  type VaultSecret,
} from "@notation/factory";
import { Project, type ProjectInstance } from "../resources/project.ts";
import {
  RouterConfig,
  type RouterConfigInstance,
} from "../resources/router-config.ts";
import { Service, type ServiceInstance } from "../resources/service.ts";
import { bindSecret } from "./bind-secrets.ts";
import { type RailwaySecret, type Vault, variableName } from "./vault.ts";

export type RouterOptions = { vault: Vault };

/**
 * `new railway.Router(...)`: the hub's Railway project, a public router
 * service with a `/data` volume and the webhook's domain, and the config,
 * which the service reads as `FACTORY_CONFIG`. Creating it binds the vault to the project and
 * generates the root key into it.
 */
export class Router extends ResourceGroup implements RouterContract {
  readonly vault: Vault;
  readonly project: ProjectInstance;
  readonly rootKeyValue: RandomKeyInstance;
  readonly rootKey: RailwaySecret;
  codeHost?: CodeHost;
  readonly service: ServiceInstance;
  readonly url: OutputRef<string>;
  readonly store: RouterConfigInstance;

  constructor(id: string, { vault }: RouterOptions) {
    super("railway/Router", id);
    this.vault = vault;
    this.project = this.add(
      new Project(`${id}-project`, { config: { name: scopedName(id, 100) } }),
    );
    this.vault.bind(this.project);
    this.rootKeyValue = this.add(
      new RandomKey(`${id}-root-key`, { config: { Bytes: 32 } }),
    );
    this.rootKey = this.vault.secret({
      id: `${id}-root-key`,
      value: this.rootKeyValue.credentials.Value,
    });
    this.service = this.add(
      new Service(`${id}-service`, {
        config: { name: "factory-router", public: true, volume: "/data" },
        dependencies: { project: this.project },
      }),
    );
    this.url = this.service.outputRef("Url");
    this.bind(this.rootKey, "FACTORY_ROOT_KEY");
    const configName = variableName(`${id}-config`);
    this.store = this.add(
      new RouterConfig(`${id}-config`, {
        config: { name: configName },
        dependencies: { project: this.project },
      }),
    );
    this.service.contribute({ vars: { FACTORY_CONFIG: `\${{shared.${configName}}}` } });
  }

  bind(secret: VaultSecret, name = bindingName(secret.id)): string {
    bindSecret(this.service, name, secret);
    return name;
  }

  channel({ connection }: RouterChannelOptions): void {
    throw new Error(
      `The Railway router ${this.id} can't run the channel of ${connection} yet: its service has no router code.`,
    );
  }

  tokenProvider({ provider }: RouterTokenProviderOptions): void {
    throw new Error(
      `The Railway router ${this.id} can't run the token provider ${provider} yet: its service has no router code.`,
    );
  }
}
