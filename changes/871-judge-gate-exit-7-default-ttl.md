---
section: Changed
issue: 871
---

**Fixtures nobody approved are the project gate's layer, and a local run reuses a reliable Judge Gate verdict for 24 hours** (#871, decision 96): `eval run` on a model judge without approved fixtures now ends with exit **7** (`gate`) under the check's own code `judge.unapproved-fixtures` (it was exit 8, `eval.judge-unapproved-fixtures`): one code, one layer, one exit code; an unreliable or inconclusive judge stays exit 8 (`eval.judge-unreliable`, `eval.judge-inconclusive`). Where neither `--judge-gate-ttl` nor `gates.yaml` names a `judgeGateTtl`, a person's own local run (`--trigger local` on a terminal) reuses a reliable verdict for 24 hours, so a repeat costs $0; every other run (CI, `pull-request`, `protected`, `release`, `schedule`) reads no cache.
