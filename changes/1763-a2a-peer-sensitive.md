---
section: Security
issue: 1763
---

**An A2A peer's `sensitive` contract fields are masked in the kept records** (#1763): an `@A2AAgent`'s `input` and `output` DTOs that no node of the flow declares were kept in clear in a history record's and a child record's `a2aCalls`. Every peer a workflow reaches — listed, reached through `deps`, bound to a token as a class or as an instance — now masks its calls by its own contract, the input by its input DTO and the output by its output DTO; a kept call of an agent no contract names keeps `<hidden: no contract of this A2A agent>` in place of its data. No migration.
