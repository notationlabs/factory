---
"@notation/factory-cloudflare": minor
---

A container instance can only use the saved state that its own runs need: the worktree and `/tmp` of its own branch or conversation, and the sessions of the agents that ran in it, in the conversations that they ran for. The step of a job can't use the sessions and worktrees that triggers saved. Before, all instances of a container shared this state.

Saved state stays where it is, and later messages in a thread resume their session as before. Upgrade the hub and redeploy the outposts to use this behaviour.

Runs that are in progress during the upgrade continue to save their work. End any sessions that are open with `factory container resume` before you upgrade. Resume a session only after its instance has slept, since an instance that was awake during the upgrade may not save it. If you upgrade from a version before 0.13, also wait for runs to finish.
