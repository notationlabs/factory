---
"@notation/factory": minor
"@notation/factory-claude": minor
"@notation/factory-codex": minor
"@notation/factory-cursor": minor
"@notation/factory-droid": minor
---

Agents' commits no longer have the trailers that their CLIs add, such as `Co-Authored-By: Claude`, and pull requests no longer have the CLIs' `Generated with` lines. Codex can still add its line to pull requests if your ChatGPT workspace turns on attribution. Set `commitTrailer` on an agent to end each of its commits with a trailer of your own. Codex now runs commands without a login shell, so they get the container's `PATH`.
