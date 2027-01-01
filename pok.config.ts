import { defineConfig } from "@pokit/core";
import { release, update } from "pok-plugins";

// One build compiles every package, and checks what `pnpm publish` would pack.
const published = (dir: string, build: string | false = false) => ({
  file: `packages/${dir}/package.json`,
  build,
});

export default defineConfig({
  appName: "factory",
  pmScripts: true,
  plugins: [
    update({
      check: "pnpm run typecheck",
      // Factory passes Durable's objects to Notation, so two versions don't typecheck.
      follows: { "@notation/durable": "@notation/reconciler" },
    }),
    release({
      // `pok changeset` records changes and `pok version` consumes them.
      // Lockstep comes from the `fixed` group in .changeset/config.json.
      changesets: true,
      packages: [
        published("factory", "pnpm build"),
        published("cloudflare"),
        published("github"),
        published("slack"),
        published("claude"),
        published("codex"),
        published("cursor"),
        published("droid"),
        published("railway"),
        published("cli"),
      ],
    }),
  ],
});
