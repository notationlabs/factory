# @notation/factory-cli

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
