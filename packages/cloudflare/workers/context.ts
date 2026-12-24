import type { ChannelContext } from "@notation/factory/router";
import type { SecretsStoreSecret } from "./types.ts";

export type Env = Record<string, unknown>;

/** What a channel or a token provider reads. The secrets and values that it declared are bound under their own names. */
export const context = (env: Env): ChannelContext => ({
  secret: async (name) => {
    const binding = env[name] as SecretsStoreSecret | undefined;
    if (!binding) throw new Error(`no secret bound as ${name}`);
    return binding.get();
  },
  value: (name) => {
    const value = env[name];
    if (typeof value !== "string") throw new Error(`no value bound as ${name}`);
    return value;
  },
});
