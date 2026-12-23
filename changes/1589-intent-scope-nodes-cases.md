---
section: Changed
issue: 1589
---

**An intent change covers only the nodes and the cases it names** (#1589): `scope.nodes` was read and validated but never enforced, so an intent signed for one node covered every node of its cohorts. A signature now records the `nodes` a case or a suite's policy ran, and `agboss gate check` (also `--pr`, which reads the base's source as text and runs none of the pull request), `gate run`, `eval approve --intent` and `eval deprecate --intent` reject a rewrite or retirement outside them with `[eval.intent-scope]`. The new optional `scope.cases` (`<suite>/<case>`) narrows an intent to the cases it names; retiring a suite's policy needs every active case named. `eval triage --write-intents` now locks `scope.cases` to the answered clusters' cases (`--cohort-wide` opts out), and `eval approve` prints and returns (`intentBlastRadius`) the blast radius of an intent change before the key is touched. Migration: an intent that names `nodes` and covers a record signed before `0.1.4` needs the base's suite `target` to be readable, else it fails closed; sign a new intent without `nodes`, or re-sign the cases.
