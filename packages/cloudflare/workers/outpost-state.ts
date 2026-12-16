import { RuntimeObject, runtimeFetch } from "@notation/durable/cloudflare";
import type { SecretsStoreSecret } from "./types.ts";

export class OutpostState extends RuntimeObject() {}

const serve = runtimeFetch({
  namespace: (env) => env.STATE_DO,
  token: (env) => env.token,
});

export default {
  async fetch(request: Request, env: { STATE_DO: unknown; STATE_TOKEN: SecretsStoreSecret }) {
    return serve(request, { STATE_DO: env.STATE_DO, token: await env.STATE_TOKEN.get() });
  },
};
