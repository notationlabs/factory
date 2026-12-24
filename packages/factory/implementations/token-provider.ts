import { fileURLToPath } from "node:url";
import { type CredentialRef, type Input, ResourceGroup } from "@notation/resource";
import type { RepoPattern, Router } from "../contracts/router.ts";

export type TokenProviderOptions = {
  router: Router;
  /** The module that exports `tokenProvider`, a `TokenProviderModule`: a file URL, or an absolute path. */
  module: URL | string;
  /** The repos whose outposts can get its tokens, in the form of the code host's `allow`. */
  allowedRepos: RepoPattern[];
  /** Credentials that the module reads with `ctx.secret(name)`. Deploy writes them to the hub's vault. */
  secrets?: Record<string, CredentialRef<string>>;
  /** Values that the module reads with `ctx.value(name)`. */
  values?: Record<string, Input<string>>;
};

/**
 * `new TokenProvider("npm", ...)`: mints the tokens of the policies that
 * outposts declare with `new Policy(id, { provider: "npm" })`. The router
 * runs the module, so containers never get its secrets.
 */
export class TokenProvider extends ResourceGroup {
  constructor(id: string, { router, module, allowedRepos, secrets = {}, values }: TokenProviderOptions) {
    if (allowedRepos.length === 0) {
      throw new Error(`The token provider ${id} has no allowedRepos, so no outpost would get its tokens.`);
    }
    super("factory/TokenProvider", id, { allowedRepos });
    router.tokenProvider({
      provider: id,
      module: module instanceof URL ? fileURLToPath(module) : module,
      secrets: Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => [name, router.vault.secret({ id: `${id}-${name}`, value })]),
      ),
      values,
    });
    router.store.contribute({ tokenProviders: { [id]: { allowedRepos } } });
  }
}
