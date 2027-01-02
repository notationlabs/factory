---
"@notation/factory": minor
"@notation/factory-cloudflare": minor
---

- `runTimeout` has no maximum. It was 12 hours. Upgrade the hub before an outpost sets a longer one. A run's tickets now last 24 hours longer than its `runTimeout`.
- `Container` takes `idleTimeout`, the longest that an agent, or a command of a job, may go without any output. It defaults to `"2h"`. Set it longer than the longest command.
- A `Job` with `durable` takes `timeout`, how long the job may work. It still defaults to 24 hours, and has no maximum.
- When a job's agent reaches `runTimeout` or `idleTimeout`, the next try goes on with its work. Before, it started again without it.
