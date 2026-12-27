---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
---

Jobs accept `maxParallel`, which lets several issues of a repository build at the same time. Reviews, tests and merges still happen one job at a time. If the default branch moves before a job's first review, Factory merges it into the job's checkout and runs the builder again to resolve any conflicts.
