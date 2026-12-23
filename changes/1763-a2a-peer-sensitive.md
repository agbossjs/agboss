---
section: Security
issue: 1763
---

**An A2A peer's `sensitive` contract fields are masked in the kept records** (#1763): an `@A2AAgent`'s `input` and `output` DTOs that no node of the flow declares were kept in clear in a history record's and a child record's `a2aCalls`. Every peer a workflow reaches — listed, reached through `deps`, bound to a token as a class or as an instance — now has its contract's `sensitive` fields hidden in the kept calls by the fields' names, at every depth, in lists, map fields and JSON texts, whatever the value looks like: a field that any DTO of the workflow marks is hidden in every kept A2A call, also where another contract declares the same name clear; two DTOs that mask one name in two ways mask it whole; a text that is no JSON as a whole and has such a name in it is hidden whole; a kept call of an agent no contract names keeps `<hidden: no contract of this A2A agent>` in place of its data. No migration.
