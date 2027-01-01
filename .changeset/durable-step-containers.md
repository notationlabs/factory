---
"@notation/factory": minor
"@notation/factory-github": minor
"@notation/factory-cloudflare": minor
---

The steps of a job with `durable` no longer take `step` and a key. Each function describes a step, and the workflow passes the description to `step.call`. Only `lock` still takes them:

```diff
-const pull = yield* github.publish(step, "publish", change);
+const pull = yield* step.call("publish", github.publish(change));
```

The steps `edit`, `review` and `run` can name the container that they run in, such as `container: { id: "browser" }`. Without it, they use the job's `container`.

Change the workflows of your outposts when you deploy the hub with this version, because the hub brings its own version of these functions.
