---
"@notation/factory": patch
"@notation/factory-cloudflare": patch
---

- The container of a job's step stops when its run has ended. Before, it kept its place under `maxInstances` until it fell asleep.
- A run waits for a free container after Cloudflare's other message for this limit too: "Maximum number of running container instances exceeded".
- Outposts get a new `sleepAfter`, `maxInstances`, `regions` and `authorizedKeys` with the deploy of the hub. Before, the deploy could still use the old values.
