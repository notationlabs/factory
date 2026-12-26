---
"@notation/factory-cloudflare": patch
---

Factory retries the same Docker push when Cloudflare's registry takes too long to acknowledge an upload. Docker can reuse layers the registry already stored.
