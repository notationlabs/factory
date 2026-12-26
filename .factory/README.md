# Try the README job

After Factory deploys this outpost from `main`, open a GitHub issue asking
for a small edit to the root `README.md`. For example, ask for the outpost
row in the “Hub and outposts” table to list jobs alongside triggers.

Apply `factory:readme` to start the job. Both the issue author and the person
applying the label need write access. Omit agent mentions so the usual
triggers don't start a separate run.

Factory opens a pull request and runs `review` and `test` in parallel.
The test runs [check-readme.mjs](./check-readme.mjs) from the base commit.
If any other file changed, Factory sends the work back to `build`.
After both agents approve, `sign-off` makes the final decision.
**Factory automatically merges the approved commit into `main`.**
Look for the verdicts on the pull request and the outcome on the issue.

To exercise the same job locally with fake GitHub, Cloudflare and Claude, run
`node --test --test-name-pattern="own README job" e2e/hub.test.ts` from the
repo root after installing dependencies. The fake builder adds an extra file
so you can verify that Factory requires a repair before sign-off.
