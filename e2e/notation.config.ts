import * as cloudflare from "@notation/cloudflare/services";
import { defineConfig } from "@notation/core/config";
import { sources } from "@notation/std/stateless";

const stateToken = new sources.Env("state-token", { config: { key: "NOTATION_STATE_TOKEN" } });

export default defineConfig({
  app: "factory-e2e",
  entry: "factory.infra.ts",
  defaultStage: "test",
  state: cloudflare.stateStore({
    name: process.env.E2E_STATE_STORE!,
    // Deploy finds the store by its name, and creates it if it's missing. Destroy needs its URL.
    url: process.env.E2E_STATE_URL || undefined,
    token: stateToken.credentials.value,
  }),
});
