---
"@notation/factory-cloudflare": minor
---

A container's image is built again only when something that the build uses has changed, such as its Dockerfile or a file that the Dockerfile copies. Before, every change in `.factory/` built all images again, even an edit to a prompt. If you relied on that to get newer versions of the runtimes' CLIs, edit a comment in the Dockerfile instead.

A new image no longer interrupts a run in an instance that started less than 13 hours ago. The run finishes on the image that it started with.

Every outpost's images are built again once when you deploy the hub with this version.
