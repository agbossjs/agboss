---
section: Added
issue: 1664
---

**Judges score a share of the kept runs** (#1664): `app.reflection.scoreSample({ tenantId, workflow, sampleRate, maxSpendUsd, maxTokens })` has the
judges of `Reflection.periodic({ judges: [{ workflow, judge, certificate }] })` score finished runs of the history and adds the verdicts to the rollups. It is
refused without a limit, and a model judge without a certificate of its calibration that matches it as it runs (`ReflectionJudgeRefusedError`,
`reflection.judge-refused`). A run is claimed before the model is called, so it is scored once per judge across instances; a dead instance's claim is taken over after
`scoreLease` (default `minutes(10)`), which a judge at work renews. A call that fails without saying its cost counts as the dearest one before it, and three
in a row, of one judge or of all, stop the scoring (`stoppedBy: "unknown-cost"`); the judges' spend is in the report, in the instance's `agboss.instance.models.spend` and `…tokens`, and per workflow in `summarize` and `agboss reflect summary`, apart from what the runs spent and with estimates apart from known costs; it counts in no budget. No verdict on an erased run is kept.

**For a store of your own:** `ReflectionRollupRepository` has two more methods, `claimScore` and `settleScore`, and a fourth table, `agboss_reflection_scores`; the
published contract checks them.
A claim made again under its `claimId` keeps the run longer.
