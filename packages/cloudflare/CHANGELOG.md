# @notation/factory-cloudflare

## 0.12.0

### Minor Changes

- eeefdce: Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

  An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.

### Patch Changes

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

- 40c48ad: Wait for the running container image to include the agent's runtime during Cloudflare rollouts. Fail the build if any runtime installer fails.
- Updated dependencies [40c48ad]
  - @notation/factory@0.11.1

## 0.11.0

### Minor Changes

- db1ef64: Run Codex with a vault-backed ChatGPT login and resume sessions across containers. Runtime plugins can now specify how to find transcripts and save refreshed credentials. The Cloudflare hub coordinates access to each login so concurrent sessions cannot overwrite each other's refreshes.

### Patch Changes

- Updated dependencies [db1ef64]
  - @notation/factory@0.11.0
