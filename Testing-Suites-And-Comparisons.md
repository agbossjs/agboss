# Suites and Comparisons (A/B testing)

How good is a change of prompt, model or settings? AGBoss answers with an **eval suite** run under
each **profile** — a named overlay of the workflow's settings ([Profiles and comparisons](Profiles-and-comparisons)) —
on the **same cases**: the suite's checks and judges score every answer, and a later run is read against
the first. The golden sets and the profile comparison of 0.1.1 are gone (#863): the cases are the suite's
([Eval suites](Eval-Suites)), and real traffic becomes draft cases with `agboss eval mine-traces
--promote-drafts`, which a person signs.

## Concepts

- **Cases** — what each side runs: the suite's `cases`, each with its `turns`, `tools`, `judges` and,
  for a metamorphic run, `variants`.
- **Profiles** — the sides of the comparison: a variant without a profile (the default one) and any
  profile of `src/config/` ([Profiles and comparisons](Profiles-and-comparisons)).
- **Checks and judges** — a code judge is free and deterministic, a model judge is paid; both come with
  the suite, and a baseline is signed ([Judges and quality gates](Judges-And-Quality-Gates)).
- **Report** — per variant: the run's artifact, its own spend and the judges' spend, the latency's
  median and 95th percentile; and each later variant read against the first, case by case.

## From the command line

```bash
npx agboss eval run --suite refunds-eval-suite --report base.run.json
npx agboss eval run --suite refunds-eval-suite --profile scout-low-thinking --baseline base.run.json --report low.run.json
```

The second run is read against the first (`--baseline`, [Eval suites](Eval-Suites)). Each run pays from the workflow's eval account, never from the production day
([FinOps](FinOps#eval-spend)).

## From code — `compareEvalSuite`

<!-- snippet-context
import type { Class } from "@agboss/core";
declare const JobScoutApplication: Class;
declare const ScreeningEvalSuite: Class;
-->

```ts
import { compareEvalSuite } from "@agboss/core/eval";

const comparison = await compareEvalSuite(JobScoutApplication, ScreeningEvalSuite, {
  variants: [
    { name: "base" }, // the first is the baseline
    { name: "scout-low-thinking", profile: "scout-low-thinking" },
  ],
  runs: 3,
});

for (const variant of comparison.variants) {
  console.log(
    `${variant.name}: $${String(variant.executionUsd)} run, $${String(variant.judgeUsd)} judges,`,
    `p95 ${String(variant.latencyP95 ?? "—")} ms`,
  );
}
console.log(comparison.comparisons.length, "later variants read against the first");
```

`compareEvalSuite(Application, Suite, { variants })` runs the suite once per variant, one after the
other, the application built under that variant's profiles, and reads every later variant against the
first as `--baseline` reads a run against an earlier one. At least two variants, each with a name of
its own (a `RangeError` otherwise); `runs`, `metamorphic`, `tracerProvider` and `processEnv` are the
options of a single run.

## With recorded runs

A comparison of recorded behaviour runs in tests with VCR cassettes: record the baseline once and
replay it ([Testing → VCR](Testing)).
