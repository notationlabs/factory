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
  /**
   * The Notation state store of outposts, or "sqlite" for the deployer's own
   * storage. It's missing from settings that were written before it existed.
   */
  state: v.optional(v.union([v.literal("sqlite"), v.object({ url: v.string() })])),
  compatibilityDate: v.string(),
  sleepAfter: v.string(),
  /** How many containers each outpost Worker runs at once. Settings from before it existed get 5. */
  maxInstances: v.optional(v.number(), 5),
  regions: v.optional(v.array(v.string())),
  /** The keys that may connect to outpost containers over SSH. */
  authorizedKeys: v.optional(v.array(AuthorizedKeySchema)),
});

export type OutpostSettings = v.InferOutput<typeof OutpostSettingsSchema>;

export const settingsOf = async (env: { FACTORY_KV: KVNamespace; OUTPOST_SETTINGS_KEY: string }): Promise<OutpostSettings> => {
  const settings = await env.FACTORY_KV.get(env.OUTPOST_SETTINGS_KEY, "json");
  if (!settings) throw new Error(`The deployer has no outpost settings in KV ${env.OUTPOST_SETTINGS_KEY}. Run \`factory infra up\`.`);
  return v.parse(OutpostSettingsSchema, settings);
};
