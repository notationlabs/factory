---
"@notation/factory-cloudflare": minor
---

A container instance can only use the saved state that its own runs need: the worktree and `/tmp` of its own branch or conversation, and the sessions of the agents and conversations that it took runs for. The step of a job can't use the sessions and worktrees that triggers saved. Before, all instances of a container shared this state.

Saved state stays where it is, and later messages in a thread resume their session as before. Upgrade the hub and redeploy the outposts to use this behaviour. If a run is in progress during an upgrade from a version before 0.13, the end of its session isn't saved.
