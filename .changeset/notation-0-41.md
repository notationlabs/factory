---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
"@notation/factory-cli": minor
"@notation/factory-github": minor
"@notation/factory-railway": minor
"@notation/factory-slack": minor
---

Factory uses Notation 0.41 and Durable 0.13. Update the `@notation/*` packages in your hub to 0.41.0 with it, then run `notation state deploy` for the state store of your outposts before `factory infra up`.

The first deploy renames the resource IDs in the state of the hub and of each outpost. After that, an earlier version of Factory or Notation can't deploy them. If the hub keeps its state in `.notation/workflows.db`, make a copy of the file first.

`factory infra up` asks before it deletes data, such as the containers of all outposts. An outpost's own deploy still deletes the containers that you remove from its config without asking.
