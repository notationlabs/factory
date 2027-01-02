# @notation/factory-cli

## 0.28.0

### Patch Changes

- @notation/factory-github@0.28.0

## 0.27.0

### Patch Changes

- @notation/factory-github@0.27.0

## 0.26.1

### Patch Changes

- a516b81: Publish from GitHub Actions, with a provenance statement that links the package to its source commit.
- Updated dependencies [a516b81]
  - @notation/factory-github@0.26.1

## 0.26.0

### Patch Changes

- Updated dependencies [5c7a877]
  - @notation/factory-github@0.26.0

## 0.25.0

### Patch Changes

- Updated dependencies [5c5f8a8]
  - @notation/factory-github@0.25.0

## 0.24.0

### Patch Changes

- @notation/factory-github@0.24.0

## 0.23.0

### Patch Changes

- Updated dependencies [6dfbc81]
  - @notation/factory-github@0.23.0

## 0.22.1

### Patch Changes

- 74d91ab: `factory infra up` and the other commands that run Notation keep its colours when `loadEnv` pipes the output, as `op run` does to mask secrets.
  - @notation/factory-github@0.22.1

## 0.22.0

### Minor Changes

- 20d30da: `factory` prints its output in colour, with the symbols that the Notation CLI uses. The output stays plain when it goes to a pipe or a file, or when `NO_COLOR` is set.

### Patch Changes

- @notation/factory-github@0.22.0

## 0.21.0

### Minor Changes

- fee7eac: This version fixes the deploys of outposts. With 0.19, a deploy that changes an outpost fails with `Invalid redirect value`.

  Factory uses Notation 0.42 and Durable 0.14. Update the `@notation/*` packages in your hub to 0.42.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  **If your hub runs Factory 0.18 or earlier, upgrade it to 0.19 first**, and let every outpost deploy once. This version can't open the state of an outpost that Factory 0.18 or earlier deployed last. A deploy with 0.19 that changes nothing, or that fails with the error above, is enough. If you skipped 0.19, the state stays as it was, and you can go on after you upgrade to 0.19.

### Patch Changes

- Updated dependencies [fee7eac]
  - @notation/factory-github@0.21.0

## 0.20.0

### Minor Changes

- e4700f3: `factory infra upgrade-state` upgrades the hub's state store to the installed version of Notation. It runs `notation state deploy` with `loadEnv` from `factory.config.ts`, so you no longer need to run Notation yourself.

### Patch Changes

- @notation/factory-github@0.20.0

## 0.19.0

### Minor Changes

- 3b61ace: Factory uses Notation 0.41 and Durable 0.13. Update the `@notation/*` packages in your hub to 0.41.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

  The first deploy renames the resource IDs in the state of the hub and of each outpost. After that, an earlier version of Factory or Notation can't deploy them. If the hub keeps its state in `.notation/workflows.db`, make a copy of the file first.

  `factory infra up` asks before it deletes data, such as the containers of all outposts. An outpost's own deploy still deletes the containers that you remove from its config without asking.

### Patch Changes

- Updated dependencies [3b61ace]
  - @notation/factory-github@0.19.0

## 0.18.0

### Patch Changes

- Updated dependencies [6422f0d]
  - @notation/factory-github@0.18.0

## 0.17.0

### Patch Changes

- @notation/factory-github@0.17.0

## 0.16.0

### Minor Changes

- 169eff1: You can pause and resume jobs. `factory jobs pause` and `factory jobs resume` apply to an issue or to a whole repository, and need the new permission `jobs:pause` in one of the hub's roles. `Job` also takes `pause` and `resume`, which are selectors for the events that do the same, such as a label. A running agent finishes and its result is saved, and no other step starts until the job is resumed.

  Issue selectors support the action `unlabeled`.

  Finish the upgrade of the hub before you pause a job, or use `pause` or `resume` in an outpost. Don't go back to an older hub while jobs are paused, since it would continue them.

### Patch Changes

- Updated dependencies [169eff1]
  - @notation/factory-github@0.16.0

## 0.15.0

### Patch Changes

- Updated dependencies [77b61f2]
  - @notation/factory-github@0.15.0

## 0.14.1

### Patch Changes

- Updated dependencies [8af61f3]
  - @notation/factory-github@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies [b6ad6d9]
  - @notation/factory-github@0.14.0

## 0.13.2

### Patch Changes

- 295e5f5: Factory uses Notation 0.39.1. Update the hub's `@notation/*` packages to 0.39.1, and any `overrides` that pin them. `factory infra up --dry-run` no longer crashes when a Worker's code is about to change. If the hub keeps its state in a store that's older than Notation 0.38, `factory infra up` and `factory infra down` stop and say to run `notation state deploy`. Before, they never finished.
- Updated dependencies [295e5f5]
  - @notation/factory-github@0.13.2

## 0.13.1

### Patch Changes

- @notation/factory-github@0.13.1

## 0.13.0

### Minor Changes

- 5fd8a2a: The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.
- e64d8b9: The hub checks an outpost's config before it stores it. A deploy fails if a policy can't get a token, because the App isn't installed on the repo, is suspended, or lacks a permission. The outpost stays as it was. A trigger that can never run gives a warning. `factory repo install` refuses an App that lacks events or permissions that the outpost needs. If a deploy fails for a reason that you can fix on GitHub, it opens the page and waits for the hub to deploy again. The hub deploys an installation's repos again when its new permissions are accepted.
- 5c20475: `factory infra status` and `factory infra replay` run from any directory. They call the hub that you've signed in to, unless `--hub`, `router` in `factory.config.ts` or `hub` in `.factory/config.ts` names another.
- fb4ede8: `factory repo uninstall` removes a repo from its hub. It opens the page where you remove the hub's GitHub App from the repo, then waits for the hub to delete the outpost. The hub's `GET /admin/serves` now answers `false` for a repo without an outpost, even when it can't check the person's role.
- b6e5620: `factory infra down` lists what it deletes and what it leaves in place, and asks you to type `yes` before it destroys the hub. `--dry-run` only prints the lists. `--yes` skips the question, and is needed when there's no terminal. It also opens the page where you delete the hub's Cloudflare builds token.

### Patch Changes

- 752eba9: `--help` and `-h` print the usage and don't run the command. Before, `factory infra up --help` deployed the hub, and `factory infra down --help` destroyed it.

  The `infra` and `repo` commands now fail when they are given a flag or argument that they don't take, instead of ignoring it.

- Updated dependencies [fc0472a]
- Updated dependencies [7b310c0]
- Updated dependencies [5fd8a2a]
- Updated dependencies [e64d8b9]
- Updated dependencies [bd1bd8f]
- Updated dependencies [e418e0d]
  - @notation/factory-github@0.13.0

## 0.12.0

### Patch Changes

- eeefdce: Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

  An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.

- Updated dependencies [eeefdce]
  - @notation/factory-github@0.12.0

## 0.11.3

### Patch Changes

- @notation/factory-github@0.11.3

## 0.11.2

### Patch Changes

- @notation/factory-github@0.11.2

## 0.11.1

### Patch Changes

- @notation/factory-github@0.11.1

## 0.11.0

### Patch Changes

- @notation/factory-github@0.11.0
