---
"@notation/factory-cli": patch
---

`--help` and `-h` print the usage and don't run the command. Before, `factory infra up --help` deployed the hub, and `factory infra down --help` destroyed it.

The `infra` and `repo` commands now fail when they are given a flag or argument that they don't take, instead of ignoring it.
