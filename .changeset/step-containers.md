---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
---

The steps of a job can run in different containers. `edit`, `review` and `exec` accept a `container`, and a step without one runs in the job's `container` as before. A command can use a container without runtimes. The nodes of `reviewedPullRequest` accept `container`, and `checkContainer` for their check.

A deploy now fails if the job's container doesn't have the runtime of a `reviewedPullRequest` agent that runs in it. Until now, the job stopped when it reached that agent.

Upgrade the hub before an outpost uses these. An older hub ignores `container` on a step, and runs the step in the job's container.
