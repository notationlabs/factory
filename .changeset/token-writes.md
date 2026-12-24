---
"@notation/factory": patch
---

Runs in one container that refresh their tokens at the same time no longer break each other's writes. Before, a reply could end with a false note that Factory couldn't refresh the run's GitHub tokens.
