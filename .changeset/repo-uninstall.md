---
"@notation/factory": minor
"@notation/factory-cli": minor
---

`factory repo uninstall` removes a repo from its hub. It opens the page where you remove the hub's GitHub App from the repo, then waits for the hub to delete the outpost. The hub's `GET /admin/serves` now answers `false` for a repo without an outpost, even when it can't check the person's role.
