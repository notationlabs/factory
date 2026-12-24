---
"@notation/factory-github": minor
---

A hub can use a GitHub App that it didn't create. Set `app` on `github.Connection` to the App's slug. The first `factory infra up` opens a local page that takes a private key and a client secret, which you generate on the App's settings page. So a hub that you recreate can keep its App and the App's installations.
