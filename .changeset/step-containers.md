---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
---

The steps of a job can run in different containers. `edit`, `review` and `exec` accept a `container`, and a step without one runs in the job's `container` as before. A command can use a container without runtimes. The nodes of `reviewedPullRequest` accept `container`, and `checkContainer` for their check.

Upgrade the hub before an outpost uses these. An older hub ignores `container` on a step, and runs the step in the job's container. The job queue can run the old version for some minutes after the upgrade, so wait for a few minutes before you push the change to the outpost.
