---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-github": minor
---

Services know which conversation a request came from. Each request that a run sends to a hub service has `x-factory-conversation`, such as `github:acme/api#42`, which the container can't set. With `events: true`, a service also gets a signed request when an issue or pull request closes, which it reads with `readServiceEvent`.

GitHub Apps now subscribe to the `pull_request` event. The next `factory infra up` opens the settings page of an existing App, where you tick **Pull request**.
