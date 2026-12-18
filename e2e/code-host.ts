import { resolve } from "node:path";
import type { CodeHost as CodeHostContract, Connection, RepoPattern, VaultSecret } from "@notation/factory";
import type { Router } from "@notation/factory-cloudflare";
import { ResourceGroup } from "@notation/resource";

const KEY = "e2e/main";

/** A code host that serves the commits in `commits.ts`, so that the tests need no GitHub App. */
export class CodeHost extends ResourceGroup implements CodeHostContract {
  readonly connection: Connection;
  readonly allow: RepoPattern[] = [{ owner: "e2e" }];

  constructor(id: string, { router, webhookKey }: { router: Router; webhookKey: VaultSecret }) {
    super("e2e/CodeHost", id);
    this.connection = { name: "main", router } as unknown as Connection;
    router.codeHost = this;
    router.channel({
      connection: KEY,
      // Notation runs a compiled copy of this file in `dist`, from this directory.
      module: resolve("channel.ts"),
      secrets: { WEBHOOK_KEY: webhookKey },
    });
    router.store.contribute({
      connections: { [KEY]: { provider: "e2e", source: "commits", credentials: {} } },
      codeHost: { provider: "e2e", connection: "main", allow: this.allow },
    });
  }
}
