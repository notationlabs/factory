---
"@notation/factory": minor
"@notation/factory-cli": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
---

You can pause and resume jobs. `factory jobs pause` and `factory jobs resume` apply to an issue or to a whole repository, and need the new permission `jobs:pause` in one of the hub's roles. `Job` also takes `pause` and `resume`, which are selectors for the events that do the same, such as a label. A running agent finishes and its result is saved, and no other step starts until the job is resumed.

Issue selectors support the action `unlabeled`.

Finish the upgrade of the hub before you pause a job, or use `pause` or `resume` in an outpost. Don't go back to an older hub while jobs are paused, since it would continue them.
