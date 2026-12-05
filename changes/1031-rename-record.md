---
section: Added
issue: 1031
---

**A renamed suite or judge keeps its approvals by one signature** (#1031, decision 134): the approval ledger has a `rename` change kind, `ChangeKind.Rename`, with a `renamedTo` item id on the old item's record, signed in the same batch as the new item's own `structural` record (`agboss eval approve --rename <old=new> --reason <why>`, or `--rename-map <file.json>`). The ledger is never edited; the old item ends retired. `agboss gate check` holds each rename record to `[eval.rename-invalid]`: it names the new item and says why, its batch holds that item's record replacing nothing, the invariant flag and every cohort are kept, and no semantic part moved with the name. `eval migrate-cases --rename <old=new>` moves a graph node's name in the suites' baselines and model cassettes, a suite's baseline file to its new name, a judge's id inside the baselines, and prints the signing command for a suite or a judge.
