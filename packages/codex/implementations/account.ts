import { ResourceGroup } from "@notation/resource";
import type { Account as AccountContract, VaultSecret } from "@notation/factory";
import { runtime } from "./runtime.ts";

export type AccountOptions = {
  /** The auth.json from a dedicated ChatGPT login, stored in the hub's vault. */
  auth: VaultSecret;
};

export class Account extends ResourceGroup implements AccountContract {
  readonly runtime = runtime;
  readonly secrets: Record<string, VaultSecret>;

  constructor(id: string, { auth }: AccountOptions) {
    super("codex/Account", id, {});
    this.secrets = { CODEX_AUTH_JSON: auth };
  }
}
