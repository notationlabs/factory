import { ResourceGroup } from "@notation/resource";
import type { OperatorAuth as OperatorAuthContract } from "@notation/factory";
import * as v from "valibot";
import { contributeRoles } from "./access.ts";
import type { Connection } from "./connection.ts";
import { user } from "./selectors.ts";

const operatorAuthConfig = v.object({
  /**
   * The GitHub users who may run the CLI against the hub, each by login or
   * by numeric account id. An id keeps matching after the user renames
   * their account.
   */
  users: v.array(v.union([v.string(), v.pipe(v.number(), v.integer())])),
});
export type OperatorAuthConfig = v.InferInput<typeof operatorAuthConfig>;

export type OperatorAuthOptions = OperatorAuthConfig & {
  connection: Connection;
};

/**
 * A shorthand for `Access` with one role, named by `id`: `users` may use
 * `deploys:read`, `deliveries:read` and `deliveries:replay` on every repo.
 */
export class OperatorAuth
  extends ResourceGroup<OperatorAuthConfig>
  implements OperatorAuthContract
{
  readonly provider = "github";
  readonly connection: Connection;

  constructor(id: string, { connection, ...config }: OperatorAuthOptions) {
    const { users } = v.parse(operatorAuthConfig, config);
    super("github/OperatorAuth", id, config);
    this.connection = connection;
    contributeRoles(connection, {
      [id]: { who: users.map(user), can: ["deploys:read", "deliveries:read", "deliveries:replay"] },
    });
  }
}
