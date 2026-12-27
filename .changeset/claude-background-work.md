---
"@notation/factory": minor
"@notation/factory-claude": minor
---

Claude Code agents can use background subagents and commands. The runner waits for them to end, and the reply is the agent's last message that has text. Before, an empty result after the background work replaced the reply, the runner stopped a background command 30 seconds after the agent's first result, and Claude Code stopped background subagents after 10 minutes.

A runtime's runner module can have `finished`, which tells the runner when a CLI that writes several results has finished its work.
