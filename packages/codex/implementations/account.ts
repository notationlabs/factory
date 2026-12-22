import { ResourceGroup } from "@notation/resource";
import type { Account as AccountContract } from "@notation/factory";
import { runtime } from "./runtime.ts";

/** Registers the CLI with the hub. Operators sign in to ChatGPT inside each container. */
export class Account extends ResourceGroup implements AccountContract {
  readonly runtime = runtime;
  readonly secrets = {};

  constructor(id: string) {
    super("codex/Account", id, {});
  }
}
