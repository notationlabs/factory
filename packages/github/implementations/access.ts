import { ResourceGroup } from "@notation/resource";
import { ACCESS_PERMISSIONS, type OperatorAuth as OperatorAuthContract, type RoleEntry } from "@notation/factory";
import * as v from "valibot";
import type { Connection } from "./connection.ts";
import { authorSets } from "./selectors.ts";

const role = v.object({
  /** Who the role is for, with the same author sets as a trigger's `from`. */
  who: authorSets,
  /** What the role lets them do. */
  can: v.pipe(v.array(v.picklist(ACCESS_PERMISSIONS)), v.minLength(1)),
  /** The repos the role covers, as the code host's `allow` names them. Without it, the role covers every repo that the hub serves. */
  repos: v.optional(v.array(v.object({ owner: v.string(), repo: v.optional(v.string()) }))),
});

const accessConfig = v.object({
  /** The roles, by name. A person may do something if any role matches them, the permission and the repo. */
  roles: v.record(v.pipe(v.string(), v.minLength(1)), role),
});
export type AccessConfig = v.InferInput<typeof accessConfig>;

export type AccessOptions = AccessConfig & { connection: Connection };

/**
 * Contributes roles to the router's config, for people who sign in with
 * GitHub through `connection`'s App. If a role names a `team()`, the App
 * also gets the organization permission Members read, which the team check
 * needs.
 */
export const contributeRoles = (connection: Connection, roles: Record<string, RoleEntry>) => {
  connection.router.store.contribute({
    operators: { provider: "github", connection: connection.name, roles },
  });
  const sets = Object.values(roles).flatMap((role) => (Array.isArray(role.who) ? role.who : [role.who]) as { kind?: string }[]);
  if (sets.some((set) => set?.kind === "team")) connection.app.contribute({ permissions: { members: "read" } });
};

/**
 * People sign in to the hub with GitHub, through the connection's App. The
 * router checks each request against the roles. Nothing is allowed by
 * default.
 */
export class Access extends ResourceGroup<AccessConfig> implements OperatorAuthContract {
  readonly provider = "github";
  readonly connection: Connection;

  constructor(id: string, { connection, ...config }: AccessOptions) {
    const { roles } = v.parse(accessConfig, config);
    super("github/Access", id, config);
    this.connection = connection;
    contributeRoles(connection, roles);
  }
}
