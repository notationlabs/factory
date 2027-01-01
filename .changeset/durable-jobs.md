---
"@notation/factory": minor
"@notation/factory-github": minor
"@notation/factory-cloudflare": minor
---

A job can run its workflow on `@notation/durable`: pass it as `durable` instead of `run`. Its steps come from `@notation/factory/steps` and `@notation/factory-github/steps`. They can run at the same time with `step.all`, and a job can update its pull request without an agent when the default branch has moved. `stop` takes the events that end a job. Jobs with `run` work as before. Deploy the hub before you use `durable` in an outpost.
