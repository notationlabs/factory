---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
---

A job's workflow is a function that you write. `new Job(id, { run })` calls it for a labelled issue, and it mixes agents with commands and your own code. The hub saves each step, so a job continues after a restart. A merge needs approvals of the exact commit.

The process that jobs had until now is `reviewedPullRequest` from `@notation/factory/workflows`. The options `workflow` and `requiredChecks` still work and are deprecated.

Jobs that are queued or running when you upgrade the hub continue after it. Their next agents wait until the outpost's container has been built again. Don't go back to an older hub while jobs are queued or running, since it can't read them.
