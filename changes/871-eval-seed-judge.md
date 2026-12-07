---
section: Added
issue: 871
---

**`agboss eval seed-judge <Judge>` drafts fixtures for a model judge** (#871, decision 96): 10 `mustPass`, 10 `mustFail` and 10 `adversarial` (3 + 3 + 3 with `--bootstrap`), one generator call per kind, written to `eval-suites/judges/<judge>.fixture-drafts.jsonl` — drafts a person reads (`eval review --judge <J> --list`) and signs (`eval approve --judge <J> --fixture <ids>`); nothing the generator wrote is trusted by a gate. `--model` / `--provider` name the generator, else the judge's own model is used with `[judge.same-model-family]`; `--max-spend` stops the calls. Output the finish does not accept, a reply with no array and a task that is no `start …` line are listed as not taken. New internal names: `seedJudgeDrafts`, `seedWorldOf`, `seedGeneratorOf`, `SEED_COUNTS`.
