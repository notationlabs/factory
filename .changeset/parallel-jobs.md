---
"@notation/factory": minor
---

`reviewedPullRequest` can build several issues at the same time with `maxParallel`. The jobs still review and merge their pull requests one at a time. A job integrates the latest default branch before its first review, so that a merge by another job doesn't repeat the reviews.
