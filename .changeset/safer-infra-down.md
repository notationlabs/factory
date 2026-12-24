---
"@notation/factory-cli": minor
"@notation/factory-cloudflare": minor
---

`factory infra down` lists what it deletes and what it leaves in place, and asks you to type `yes` before it destroys the hub. `--dry-run` only prints the lists. `--yes` skips the question, and is needed when there's no terminal. It also opens the page where you delete the hub's Cloudflare builds token.
