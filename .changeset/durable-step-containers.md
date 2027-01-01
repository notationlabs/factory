---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
---

The steps `edit`, `review` and `run` of a job with `durable` can name the container that they run in, such as `container: { id: "browser" }`. Without it, they use the job's `container`. Deploy the hub before you use it in an outpost.
