# @notation/factory-codex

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

### Minor Changes

- 6dfbc81: Jobs wait when Claude Code or Codex reports an account usage limit. The issue shows when Factory will try again. The interrupted agent resumes with its session and checkout. Upgrade the hub and redeploy the outposts to use this behaviour.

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

### Patch Changes

- Updated dependencies [fee7eac]
  - @notation/factory@0.21.0

## 0.20.0

### Patch Changes

- @notation/factory@0.20.0

## 0.19.0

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

- dc1abaf: Agents' commits no longer have the trailers that their CLIs add, such as `Co-Authored-By: Claude`, and pull requests no longer have the CLIs' `Generated with` lines. Codex can still add its line to pull requests if your ChatGPT workspace turns on attribution. Set `commitTrailer` on an agent to end each of its commits with a trailer of your own. Codex now runs commands without a login shell, so they get the container's `PATH`.
- 7b310c0: A comment that starts with `/compact [focus]`, on its own or after the agent's mention, compacts the agent's session, and the reply gives the session's size before and after. Claude Code, Codex and Droid support it. Codex ignores the focus. A runtime supports it with `compact` in its runner module.
- 5fd8a2a: The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.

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

- b081a8f: The final reply footer now shows the model and reasoning effort Codex used, even when the agent leaves those settings unset.
- Updated dependencies [b081a8f]
  - @notation/factory@0.11.3

## 0.11.2

### Patch Changes

- 1290843: Install the full Codex CLI package so Code Mode can run shell commands. Check that both helper programs start during the image build.
  - @notation/factory@0.11.2

## 0.11.1

### Patch Changes

- Updated dependencies [40c48ad]
  - @notation/factory@0.11.1

## 0.11.0

### Minor Changes

- db1ef64: Run Codex with a vault-backed ChatGPT login and resume sessions across containers. Runtime plugins can now specify how to find transcripts and save refreshed credentials. The Cloudflare hub coordinates access to each login so concurrent sessions cannot overwrite each other's refreshes.

### Patch Changes

- Updated dependencies [db1ef64]
  - @notation/factory@0.11.0
