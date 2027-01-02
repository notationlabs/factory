# @notation/factory-railway

## 0.28.0

### Patch Changes

- Updated dependencies [cd1a630]
  - @notation/factory@0.28.0

## 0.27.0

### Patch Changes

- @notation/factory@0.27.0

## 0.26.1

### Patch Changes

- a516b81: Publish from GitHub Actions, with a provenance statement that links the package to its source commit.
- Updated dependencies [a516b81]
  - @notation/factory@0.26.1

## 0.26.0

### Patch Changes

- Updated dependencies [5c7a877]
  - @notation/factory@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [5c5f8a8]
- Updated dependencies [5c5f8a8]
  - @notation/factory@0.25.0

## 0.24.0

### Patch Changes

- @notation/factory@0.24.0

## 0.23.0

### Patch Changes

- Updated dependencies [b6fadf2]
- Updated dependencies [6dfbc81]
  - @notation/factory@0.23.0

## 0.22.1

### Patch Changes

- @notation/factory@0.22.1

## 0.22.0

### Patch Changes

- @notation/factory@0.22.0

## 0.21.0

### Minor Changes

- fee7eac: This version fixes the deploys of outposts. With 0.19, a deploy that changes an outpost fails with `Invalid redirect value`.

  Factory uses Notation 0.42 and Durable 0.14. Update the `@notation/*` packages in your hub to 0.42.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  **If your hub runs Factory 0.18 or earlier, upgrade it to 0.19 first**, and let every outpost deploy once. This version can't open the state of an outpost that Factory 0.18 or earlier deployed last. A deploy with 0.19 that changes nothing, or that fails with the error above, is enough. If you skipped 0.19, the state stays as it was, and you can go on after you upgrade to 0.19.

### Patch Changes

- Updated dependencies [fee7eac]
  - @notation/factory@0.21.0

## 0.20.0

### Patch Changes

- @notation/factory@0.20.0

## 0.19.0

### Minor Changes

- 3b61ace: Factory uses Notation 0.41 and Durable 0.13. Update the `@notation/*` packages in your hub to 0.41.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  The first deploy renames the resource IDs in the state of the hub and of each outpost. After that, an earlier version of Factory or Notation can't deploy them. If the hub keeps its state in `.notation/workflows.db`, make a copy of the file first.

  `factory infra up` asks before it deletes data, such as the containers of all outposts. An outpost's own deploy still deletes the containers that you remove from its config without asking.

### Patch Changes

- Updated dependencies [3b61ace]
  - @notation/factory@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [6422f0d]
  - @notation/factory@0.18.0

## 0.17.0

### Patch Changes

- Updated dependencies [c3526d3]
  - @notation/factory@0.17.0

## 0.16.0

### Patch Changes

- Updated dependencies [169eff1]
  - @notation/factory@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [77b61f2]
- Updated dependencies [5005632]
  - @notation/factory@0.15.0

## 0.14.1

### Patch Changes

- Updated dependencies [8af61f3]
  - @notation/factory@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies [b6ad6d9]
  - @notation/factory@0.14.0

## 0.13.2

### Patch Changes

- 295e5f5: Factory uses Notation 0.39.1. Update the hub's `@notation/*` packages to 0.39.1, and any `overrides` that pin them. `factory infra up --dry-run` no longer crashes when a Worker's code is about to change. If the hub keeps its state in a store that's older than Notation 0.38, `factory infra up` and `factory infra down` stop and say to run `notation state deploy`. Before, they never finished.
- Updated dependencies [295e5f5]
  - @notation/factory@0.13.2

## 0.13.1

### Patch Changes

- @notation/factory@0.13.1

## 0.13.0

### Minor Changes

- 5fd8a2a: The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.
- 020c3f8: The Railway resources call Railway's API, with `RAILWAY_API_TOKEN` and an optional `RAILWAY_WORKSPACE_ID`. They create the hub's project, project token, services, volumes, domains and sealed variables. The router reads its config from the variable `FACTORY_CONFIG`. The router and deployer still have no code to run on Railway.
- 85460b6: A hub mints tokens for custom policies. `new TokenProvider("npm", { router, module, allowedRepos })` runs a module that mints the tokens of each `new Policy(id, { provider: "npm" })`. The runner writes them to `/data/tokens/<policy>` and refreshes them during the run. A policy whose provider the hub doesn't have, or that doesn't allow the repo, now fails the deploy and its runs. Before, the policy got no token.

### Patch Changes

- Updated dependencies [dc1abaf]
- Updated dependencies [7b310c0]
- Updated dependencies [5fd8a2a]
- Updated dependencies [e64d8b9]
- Updated dependencies [5c20475]
- Updated dependencies [bd1bd8f]
- Updated dependencies [fb4ede8]
- Updated dependencies [dc1abaf]
- Updated dependencies [e418e0d]
- Updated dependencies [85460b6]
- Updated dependencies [85460b6]
  - @notation/factory@0.13.0

## 0.12.0

### Patch Changes

- eeefdce: Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

  An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.

- Updated dependencies [eeefdce]
  - @notation/factory@0.12.0

## 0.11.3

### Patch Changes

- Updated dependencies [b081a8f]
  - @notation/factory@0.11.3

## 0.11.2

### Patch Changes

- @notation/factory@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [40c48ad]
  - @notation/factory@0.11.1

## 0.11.0

### Patch Changes

- Updated dependencies [db1ef64]
  - @notation/factory@0.11.0
