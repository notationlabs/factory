import { readFileSync } from "node:fs";
import { ResourceGroup } from "@notation/resource";
import type { CodeHost as CodeHostContract, RepoPattern } from "@notation/factory";
import * as v from "valibot";
import type { Connection } from "./connection.ts";

const repoPatterns = v.array(v.object({ owner: v.string(), repo: v.optional(v.string()) }));

const codeHostConfig = v.object({
  allow: repoPatterns,
  /**
   * The repos that jobs can create issues in, as the App. Each `repo` is an `owner/name`, and `from` are the repos whose
   * jobs can do it. A `repo` needs the App, but no outpost.
   */
  issueRepos: v.optional(v.array(v.object({ repo: v.pipe(v.string(), v.regex(/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/, "Use owner/name")), from: repoPatterns }))),
});
export type CodeHostConfig = v.InferInput<typeof codeHostConfig>;

export type CodeHostOptions = CodeHostConfig & { connection: Connection };

/**
 * `new github.CodeHost(...)`: the infra's repos are on GitHub. Installed repos
 * that match `allow` get outposts, and the router mints their containers'
 * installation tokens through the connection's App. Those last an hour and can
 * be limited to one repo and a set of permissions, so every `github.Policy`
 * passes. Its runner module clones and pushes with those tokens, and gives
 * the image's `gh` the run's token.
 */
export class CodeHost
  extends ResourceGroup<CodeHostConfig>
  implements CodeHostContract
{
  readonly connection: Connection;
  readonly allow: RepoPattern[];

  constructor(id: string, { connection, ...config }: CodeHostOptions) {
    const { allow, issueRepos } = v.parse(codeHostConfig, config);
    super("github/CodeHost", id, config);
    this.connection = connection;
    this.allow = allow;
    const { router } = this.connection;
    if (router.codeHost) throw new Error(`An infra has one code host, and ${router.codeHost.id} is declared already.`);
    router.codeHost = this;
    this.connection.router.store.contribute({
      codeHost: {
        provider: "github",
        connection: this.connection.name,
        allow,
        ...(issueRepos && { issueRepos }),
      },
    });
  }

  get runner() {
    return readFileSync(new URL("../runner/index.ts", import.meta.url), "utf8");
  }
}
