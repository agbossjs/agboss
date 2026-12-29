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
  its routers and the limits are code (`@Workflow({ flow, executionLimits: { maxSteps } })`, the application's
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

## Comparing profiles on live traffic (#1665)

An online experiment sends a share of the live roots to a profile (`ProfileSplit`) or mirrors them into dry runs under it
(`ShadowMirror`); [ADR-0048](ADR-0048-Online-experiments-auto-rollback-and-build-pinned-canaries) says how a variant is judged, rolled back and promoted.

- **Only roots of `app.enqueue` take part.** A direct `app.execute` stays on the profile the instance runs with and is in no arm. A schedule's roots take part in no experiment. The call that creates an
  experiment says so in its warnings.
- A candidate profile is assembled before the experiment is written. One that does not exist, is invalid, or changes the storage is refused.
- `app.experiments` creates, moves and ends an experiment, and `agboss experiments` does it on the command line ([CLI](CLI)). `gate` tells a
  pipeline by its exit code whether a variant may be promoted. A promoted variant takes every root until `close`: deploy it as the default in code first.
- One worker at a time looks at the experiments every 30 seconds and rolls a bad variant back alone. How runs go comes from the reflection rollups
  (`reflection`, on by default), by the hour. While no worker runs, a split with a guardrail, a spend cap or `auto-progressive` is refused
  (`experiment.not-monitored`).
- **A split's spend cap is not exact.** It is read from the cost ledger at each look, so a variant can spend its cap, plus what it spends in 35 seconds (about
  two minutes when the watching worker crashed), plus the rest of the runs under way: at 600 runs an hour of $0.05 that is $0.29, or $1.04 after a crash. A
  cluster needs a shared ledger: the default one is each instance's own memory, and so is a cap kept in it. A mirror's `maxSpendUsd` is a budget of its shadows, read before each call.
- **A root is in one split**, the oldest that covers its tenant. A younger split that overlaps it gets none of the shared roots until the older one has
  ended; `create` warns of it and names the older one.
- A promotion is weighed on what the variant did at the weight it has: each step and each reweight collects `minRunsPerVariant` anew. A variant with
  weight 0 is never advanced.
- A thread stays on its first variant (`stickyBy`), and a started execution finishes under the profile it began with.
