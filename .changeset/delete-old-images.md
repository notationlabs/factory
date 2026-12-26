---
"@notation/factory-cloudflare": patch
---

The deployer deletes a container's old images from Cloudflare's registry after each build. It keeps the three newest and the one that's running. Before, every build's image stayed, until the account's image storage was full and builds failed.
