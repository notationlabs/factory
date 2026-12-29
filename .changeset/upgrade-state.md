---
"@notation/factory-cli": minor
---

`factory infra upgrade-state` upgrades the hub's state store to the installed version of Notation. It runs `notation state deploy` with `loadEnv` from `factory.config.ts`, so you no longer need to run Notation yourself.
