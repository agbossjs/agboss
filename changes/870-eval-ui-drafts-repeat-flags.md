---
section: Changed
issue: 870
---

**`agboss eval ui` saves a run as a draft, not a golden case; `--case`, `--item`, `--fixture` and `--judge` repeat; `eval deprecate --tag`** (#870, decision 100): the _Save as golden case_ button is gone with its `ui/golden-*` modules and its read of the execution history — each run now has _Save as draft_, which writes what the run observed (tools, route, answer; no input, no expectation) into the suite's `<suite>.eval-drafts.json` from the report alone (`EvalDraftSource.Run`, `draftOfRun`, `withDraft`; internal). A draft gates nothing; it becomes a case by being written into the suite's `cases` and signed (`eval approve --case`). `eval approve --case a --case b` (and `--item`, `--fixture`) and `eval deprecate --case/--judge/--tag` take repeated flags, each also a comma list; `eval deprecate --tag <tag>` retires the cases of `--suite` in that cohort (a bare word is `tag:<word>`; a tag no case carries is a usage error). The ledger's findings in `eval review` now use whether the project has a baseline (any `<suite>.baseline.json` in `--baseline-dir`, default `eval-suites/baselines`), not a constant `false`.
