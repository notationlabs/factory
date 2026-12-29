---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-cli": minor
"@notation/factory-github": minor
"@notation/factory-railway": minor
"@notation/factory-slack": minor
---

Factory uses Notation 0.42 and Durable 0.14. Update the `@notation/*` packages in your hub to 0.42.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

**If your hub runs Factory 0.18 or earlier, upgrade it to 0.19 first**, and let every outpost deploy once. This version can't open the state of an outpost that Factory 0.18 or earlier deployed last. If you skipped 0.19, the state stays as it was, and you can go on after you upgrade to 0.19.
