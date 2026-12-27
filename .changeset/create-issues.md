---
"@notation/factory": minor
"@notation/factory-github": minor
"@notation/factory-cloudflare": minor
---

A job's workflow can create issues in another repository, as the hub's GitHub App, with the new step `createIssue`. The hub's `github.CodeHost` and the `Job` must both name the repository in `issueRepos`. The hub removes mentions, references and HTML from the text.

`edit` and `review` accept `notes`, which asks the agent for a text apart from its summary. `reviewedPullRequest` accepts `followUp`, which creates an issue from the builder's notes after the merge.

Upgrade the hub before an outpost uses these.
