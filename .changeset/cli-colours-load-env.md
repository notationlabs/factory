---
"@notation/factory-cli": patch
---

`factory infra up` and the other commands that run Notation keep its colours when `loadEnv` pipes the output, as `op run` does to mask secrets.
