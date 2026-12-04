---
section: Changed
issue: 888
---

**The records of a `casesFrom` dataset are digested by the gate of a pull request** (#888, #1467, #1466, ADR-0038, decision 117 rule 3). A suite that names its cases with `casesFrom: "<path>"` (or a list of literal paths; JSONL, or YAML as one sequence of records) no longer makes `gate check --pr` and `eval approve` refuse with `eval.source-digest-incomplete`: the file is read as data, never loaded (no symbolic link, nothing outside the project, no YAML alias, tag or duplicate key), and each record is a case `case:<suite>/<name>` with a digest of its own — its canonical JSON text, the files it names with `fileFrom`, the suite's cassettes. A row changed, removed or added is seen; moving the file or reordering its rows changes nothing, and two branches that add different rows change no other item. A dataset that is absent, not parseable, has a record without a text `name`, a name twice, more than 5000 records, or a path that is not a string literal is still refused.
