import { defineConfig, sqlite } from "@notation/core/config";

export default defineConfig({
  app: "factory",
  state: sqlite(),
  entry: "factory.infra.ts",
  defaultStage: "test",
});
