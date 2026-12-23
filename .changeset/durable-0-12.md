---
"@notation/factory-cloudflare": minor
"@notation/factory": patch
"@notation/factory-claude": patch
"@notation/factory-cli": patch
"@notation/factory-codex": patch
"@notation/factory-cursor": patch
"@notation/factory-droid": patch
"@notation/factory-github": patch
"@notation/factory-railway": patch
"@notation/factory-slack": patch
---

Factory uses Notation 0.38, which needs a state store of the same version. Update the hub's `@notation/*` packages to 0.38.0 and run `notation state deploy` before `factory infra up`. With an older store, deploys never finish.

An outpost deploy that Notation stops, because it can't resume it safely, now fails with an error.
