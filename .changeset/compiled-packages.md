---
"@notation/factory": minor
"@notation/factory-cli": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
"@notation/factory-slack": minor
"@notation/factory-claude": minor
"@notation/factory-codex": minor
"@notation/factory-cursor": minor
"@notation/factory-droid": minor
"@notation/factory-railway": minor
---

The packages are published as JavaScript with type declarations, so Node can import them without Bun. The `factory` CLI runs on Node 22.18 or later, and `factory infra` runs the `notation` command that the hub installs. `@notation/factory-cloudflare` no longer contains its tests' local files.
