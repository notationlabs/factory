---
"@notation/factory": patch
"@notation/factory-claude": patch
"@notation/factory-cli": patch
"@notation/factory-cloudflare": patch
"@notation/factory-codex": patch
"@notation/factory-cursor": patch
"@notation/factory-droid": patch
"@notation/factory-github": patch
"@notation/factory-railway": patch
"@notation/factory-slack": patch
---

Factory uses Notation 0.39.1. Update the hub's `@notation/*` packages to 0.39.1, and any `overrides` that pin them. `factory infra up --dry-run` no longer crashes when a Worker's code is about to change. If the hub keeps its state in a store that's older than Notation 0.38, `factory infra up` and `factory infra down` stop and say to run `notation state deploy`. Before, they never finished.
