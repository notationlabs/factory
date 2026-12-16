import * as cloudflare from "@notation/cloudflare/services";
import { defineConfig } from "@notation/core/config";
import { secrets } from "@notation/std/stateless";

export default defineConfig({
  app: "factory",
  state: cloudflare.stateStore({
    name: "factory-example-hub-state",
    token: new secrets.Dotenv("hub-state-token", {
      config: { path: ".env", key: "NOTATION_STATE_TOKEN" },
    }),
  }),
  entry: "factory.infra.ts",
  defaultStage: "test",
});
