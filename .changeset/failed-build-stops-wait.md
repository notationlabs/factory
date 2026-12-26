---
"@notation/factory-cloudflare": patch
---

A run that waits for an image with its runtime stops waiting if the image's build failed or was cancelled, and its reply links to the build's log. Before, it waited 30 minutes for an image that couldn't arrive.
