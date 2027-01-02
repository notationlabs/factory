import * as v from "valibot";
import type { KVNamespace } from "./types.ts";

/** An SSH public key that may connect to outpost containers. Cloudflare accepts only ssh-ed25519 keys. */
export const AuthorizedKeySchema = v.object({
  name: v.pipe(v.string(), v.nonEmpty("An authorized key needs a name.")),
  publicKey: v.pipe(
    v.string(),
    v.regex(/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( .*)?$/, "An authorized key must be an ssh-ed25519 public key, such as the contents of ~/.ssh/id_ed25519.pub."),
  ),
});

export type AuthorizedKey = v.InferOutput<typeof AuthorizedKeySchema>;

/**
 * The settings of outpost containers, which the deployer's Worker has as a
 * binding. KV can return an old value for a minute after a write, and the
 * hub's deploy has the outposts deployed again at once.
 */
export const OutpostContainersSchema = v.object({
  sleepAfter: v.string(),
  /** How many containers each outpost Worker runs at once. */
  maxInstances: v.number(),
  regions: v.optional(v.array(v.string())),
  /** The keys that may connect to outpost containers over SSH. */
  authorizedKeys: v.optional(v.array(AuthorizedKeySchema)),
  /** The containers that run as Fly.io Sprites. */
  sprites: v.optional(v.array(v.object({ repo: v.string(), container: v.string() }))),
});

/**
 * How the deployer builds outpost Workers. `cloudflare.Deployer` writes it
 * to KV rather than binding it, since it holds the deployer Worker's
 * generated name.
 */
export const OutpostSettingsSchema = v.object({
  accountId: v.string(),
  /** The Artifacts namespace that holds each outpost Worker's source. */
  namespace: v.string(),
  /** The start of each outpost Worker's name. */
  prefix: v.string(),
  /** The deployer Worker's name, which outpost Workers bind as a service. */
  deployer: v.string(),
  /** The router's URL, which the deployer reports builds to. */
  router: v.string(),
  /** The router Worker's name, which outpost Workers bind to reach the hub's services. */
  routerWorker: v.string(),
  /** The Notation state store of outposts, or "sqlite" for the deployer's own storage. */
  state: v.union([v.literal("sqlite"), v.object({ url: v.string() })]),
  compatibilityDate: v.string(),
});

export type OutpostSettings = v.InferOutput<typeof OutpostSettingsSchema> & v.InferOutput<typeof OutpostContainersSchema>;

export const settingsOf = async (env: { FACTORY_KV: KVNamespace; OUTPOST_SETTINGS_KEY: string; OUTPOST_CONTAINERS: unknown }): Promise<OutpostSettings> => {
  const settings = await env.FACTORY_KV.get(env.OUTPOST_SETTINGS_KEY, "json");
  if (!settings) throw new Error(`The deployer has no outpost settings in KV ${env.OUTPOST_SETTINGS_KEY}. Run \`factory infra up\`.`);
  return { ...v.parse(OutpostSettingsSchema, settings), ...v.parse(OutpostContainersSchema, env.OUTPOST_CONTAINERS) };
};
