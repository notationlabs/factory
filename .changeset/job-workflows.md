---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
---

A job's workflow is a function that you write. `new Job(id, { run })` calls it for a labelled issue, and it mixes agents with commands and your own code. The hub saves each step, so a job continues after a restart. A merge needs approvals of the exact commit.

The process that jobs had until now is `reviewedPullRequest` from `@notation/factory/workflows`. The options `workflow` and `requiredChecks` still work and are deprecated.

After you upgrade the hub, new steps of jobs wait until each outpost's container has been built again.
