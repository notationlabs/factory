/** The repo that the test's code host serves. */
export const REPO = "e2e/app";

/**
 * The `.factory/` files of an outpost with a container for each entry of
 * `steps`, whose image runs that command. Factory's layers need Debian.
 */
const outpost = (steps: Record<string, string>): Record<string, string> => ({
  "infra.ts": [
    `import { Container } from "@notation/factory";`,
    ...Object.keys(steps).map((id) => `new Container("${id}", { image: "./${id}.Dockerfile" });`),
  ].join("\n"),
  ...Object.fromEntries(Object.entries(steps).map(([id, step]) => [`${id}.Dockerfile`, `FROM debian:bookworm-slim\nRUN ${step}\n`])),
});

/** The `.factory/` files at each commit of the repo. */
export const COMMITS = {
  first: outpost({ dev: "echo 1" }),
  unchanged: outpost({ dev: "echo 1" }),
  second: outpost({ dev: "echo 2" }),
  third: outpost({ dev: "echo 3" }),
  broken: outpost({ dev: "echo 3", ci: "false" }),
  removed: outpost({ dev: "echo 3" }),
  none: {},
};

export type Commit = keyof typeof COMMITS;
