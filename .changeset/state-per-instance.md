---
"@notation/factory-cloudflare": minor
---

A container instance can only use the saved state that its own runs need: the worktree and `/tmp` of its own branch or conversation, and the sessions of the agents that ran in it, in the conversations that they ran for. The step of a job can't use the sessions and worktrees that triggers saved. Before, all instances of a container shared this state.

Saved state stays where it is, and later messages in a thread resume their session as before. Upgrade the hub and redeploy the outposts to use this behaviour.

End any sessions that are open with `factory container resume` before you upgrade, and open them again after it. The new version can't always tell which session such a connection uses, and then doesn't save it. If you upgrade from a version before 0.13, also wait for runs to finish, since work that a run does after the upgrade may not be saved.
