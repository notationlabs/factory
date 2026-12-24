---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-railway": minor
---

A hub mints tokens for custom policies. `new TokenProvider("npm", { router, module, allowedRepos })` runs a module that mints the tokens of each `new Policy(id, { provider: "npm" })`. The runner writes them to `/data/tokens/<policy>` and refreshes them during the run. A policy whose provider the hub doesn't have, or that doesn't allow the repo, now fails the deploy and its runs. Before, the policy got no token.
