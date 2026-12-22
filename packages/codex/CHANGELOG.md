# @notation/factory-codex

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
