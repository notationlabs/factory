---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
"@notation/factory-cli": minor
---

The hub checks an outpost's config before it stores it. A deploy fails if a policy can't get a token, because the App isn't installed on the repo, is suspended, or lacks a permission. The outpost stays as it was. A trigger that can never run gives a warning. `factory repo install` refuses an App that lacks events or permissions that the outpost needs. If a deploy fails for a reason that you can fix on GitHub, it opens the page and waits for the hub to deploy again. The hub deploys an installation's repos again when its new permissions are accepted.
