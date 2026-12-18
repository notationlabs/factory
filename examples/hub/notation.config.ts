import { defineConfig, sqlite } from "@notation/core/config";

export default defineConfig({
  app: "factory",
  // For this test hub only. It keeps the hub's state in a local SQLite file, so
  // only this machine can deploy it. In production, use `cloudflare.stateStore`.
  state: sqlite(),
  entry: "factory.infra.ts",
  defaultStage: "test",
});
