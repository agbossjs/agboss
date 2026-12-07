---
section: Added
issue: 870
---

**`agboss eval variants` synthesizes DTO-validated paraphrase and counterfactual variant drafts** (#870 AC1, decision 107): `agboss eval variants [--suite <name>] [--case <name>] [--count <n>] [--model <id>] [--provider <name>] [--max-spend <usd>] [--max-tokens <n>] [--out <file>] [--json]` reuses the `seed-judge` generator pattern for both workflow and isolated node suites, validates every generated input against the start's or node's DTO schema, accepts only `VariantRelation`s applicable to the suite kind (`same-decision`, `same-route`, `must-clarify`, `expected-route` naming a real node/route, `expected-finish` naming a real finish — never `custom`), preserves serialized `given` fixtures, and merges drafts (`source: "variant"`) into `<suite>.eval-drafts.json` without mutating `.eval-suite.ts`. Registers `eval.variants-no-models` for `agboss explain`. New names (internal): `EvalDraftSource.Variant`, `EvalDraftVariantRelation`, `generateVariantDrafts`, `mergeVariantDrafts`, `parseDraftsFile`, `variantCasesOf`, `variantGeneratorOf`, `variantPromptOf`, `variantsWorldOf`, and the `eval variants` subcommand.
