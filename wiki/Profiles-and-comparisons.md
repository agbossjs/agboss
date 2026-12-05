# Profiles and comparisons

Run a workflow, or compare it with itself, under another configuration — without committing a code change.
Decision: [ADR-0008](ADR-0008-Declarative-profiles-and-explicit-versions).

## Versions

Every workflow config has an explicit `version` (e.g. `1.0.0`). Every run (Turn) stores it together
with a hash of the resolved config + prompts, and the first run of a version keeps a full snapshot.
Same version, different content → a warning on start:

```
warning: config "job-scout" 1.0.0 changed without a version bump (hash 3f2a…)
```

## Profiles (Spring-Boot-like)

`profiles/<workflow>/<profile>.yaml` lists only what differs from the TypeScript base:

```yaml
# yaml-language-server: $schema=../../schema/profile.schema.json
profile: scout-low-thinking
version: 1.0.0-low-thinking # required, must differ from the base
agents:
  scout:
    thinking: { budgetTokens: 2000 }
prompts:
  scout: { file: scout-strict.md } # or inline text; replaces the agent's prompt
```

- Overridable: `defaults` (`uncompactedTurns` among them), `compactions.<name>` (its model,
  `turnsBetweenCompactions`, `summaryQueueLength`), `agents.*` (any field, any depth), `prompts`. The flow,
  its routers and the limits are code (`@Workflow({ flow, maxSteps })`, the application's
  `@Budget`s) — not profile keys (#116).
- Objects merge key by key; arrays and scalars replace. The merged config is validated again.
- Typos and unknown agents fail with the file and the key (`profiles/…yaml: agents.coder.thinkin: …`).
- `schema/profile.schema.json` is generated from the zod schema (a test fails
  when it is stale) → autocomplete and validation in editors with the YAML language server.

Use a profile anywhere: `agboss chat --profile scout-low-thinking` (also `agboss run`,
`agboss eval run`), in code `createApp(App, { profile,
profileRoot })` and in a test `testWith(App, { profile, profileRoot })` (#895). `base` means no
profile. An unknown name is a `ProfileError` that lists the profiles that exist; a model a profile
switches to one its provider does not list is `[model.unknown-model]` at assembly. Every workflow of the
application, the child workflows too, takes the profile, so each needs a file of that name.
`profileRoot` is where `profiles/` is (default `process.cwd()`); in a monorepo or when the tests run
from the repository root give the package directory with
`fileURLToPath(new URL("..", import.meta.url))` from a test in `tests/` — not `.pathname`, which is
no path on Windows. See [Testing](Testing#a-profile-in-a-test).

## Comparing profiles

Run the same eval suite under each profile and read the two artifacts side by side (`agboss eval run --suite <name> --profile scout-low-thinking --report low.run.json`), or in code `compareEvalSuite(App, Suite, { variants })` from `@agboss/core/eval`: the suite is run once per variant — the application built under that variant's profiles — and every later variant is compared with the first, case by case ([Eval suites](Eval-Suites)). Each run is gated by the suite's checks and its signed baseline; everything runs within the application's budgets (#261) and stops cleanly once one is exhausted ([FinOps](FinOps#eval-spend)).
