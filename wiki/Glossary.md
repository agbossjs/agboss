# Glossary

The words of the gates and the trust model set in release 0.1.2, one definition each, as settled in #1480 and the decisions of #1453 it
rests on. A word that names two things in the issues is written with its qualifier here. Names of
commands, fields and diagnostics are provisional until example code is agreed, as every issue of the
release says; the shapes below are the ones the issues state, not a finished format.

Every command is run as `agboss <domain> <verb>`; in this page its domain and verb are written alone.

- [The three kinds of guarantees](#the-three-kinds-of-guarantees)
- [Exit codes 0–10](#exit-codes-010)
- [One build, three identities](#one-build-three-identities)
- [What a case says: expected, observed, variants](#what-a-case-says-expected-observed-variants)
- [Cohorts and slices](#cohorts-and-slices)
- [Gates](#gates)
- [Regression over k runs](#regression-over-k-runs)
- [The trust model](#the-trust-model)
- [Words that meant two things](#words-that-meant-two-things)
- [Command domains](#command-domains)
- [Conventions no issue states once](#conventions-no-issue-states-once)
- [Not settled yet](#not-settled-yet)

## The three kinds of guarantees

Kept apart in every text (#1453, "The frame"). A sentence about a guarantee says which kind it is.

| Kind | Who gives it | How it holds | Where it is stated |
| --- | --- | --- | --- |
| **Structure** | the language: `check` (Layer 1) | static — decided from the source alone, with no run | #1455, S1–S9 |
| **Effects** | the runtime | at run time, on every instance: P1–P8 | [Guarantees](Guarantees) |
| **Behaviour** | the project gate (Layer 3) | statistically — over runs of cases that people signed | #861, #1464 |

The target is a language that compiles, though it emits no bytecode, as TypeScript does: `check` is the
compile step, `describe --json` the artifact, `.agboss/types.d.ts` the declarations. Unlike TypeScript the
artifact is not erased: its hashes live in checkpoints, records and events.

The **three layers** of #1464 are defined by what each reads: the language (`check`, offline, from the
source alone), compatibility (`check --against`, the source against live snapshots) and the project gate
(`gate check` and `gate run`, the repository, the ledger and the gate's policy).

```text
check                       -> structure   (exit 3 on a language error)
check --against <snapshots> -> compatibility (exit 6)
gate check / gate run       -> behaviour, and the project's own rules (exit 7, 5, 8)
```

## Exit codes 0–10

One table for the whole CLI, with no collision (#1453 decision 49; #1464, #1480). The exit code is the
layer: a script or an agent reads it first.

| Code | Name | When |
| --- | --- | --- |
| `0` | OK | the command did what it was asked |
| `1` | internal | an error of the tool itself, never a verdict |
| `2` | usage | a wrong command, flag or argument — also a hardware-signing command run where no person can touch the key (`usage.human-touch-required`, decision 78) |
| `3` | language | `check` found an error |
| `4` | conflict | `ScaffoldConflictError`: a generator would overwrite a file — kept for this alone |
| `5` | quality regression | `RegressionDetected`, a slice or a Pareto breach |
| `6` | compatibility | `check --against` |
| `7` | project gate | `gate check`; promoted warnings; the `models`, `supply-chain`, `tests.command`, `build` and `attest` failures inside `gate run` |
| `8` | eval-blocked | `judge-unreliable`, `judge-changed`, `budget-exceeded`, `holdout-unavailable`, `eval.simulator-invalid`, `Inconclusive` |
| `9` | outcome unknown | `remote.outcome-unknown`: a change sent with `--remote` whose answer was lost, or that failed where it may have run — read the state before asking again |
| `10` | unverified | `deploy check`, `check --deployment`: no rule is broken, but the manifests leave open something a rule needs — not a pass (#1617) |

Inside `gate run <trigger>` the stages run fail-fast and keep each layer's own code (decisions 58 and 66):

```text
check (3, or 7 if promoted)
  -> check --against (6, or 7 if promoted)
  -> gate check, models, supply-chain, tests.command (7)
  -> eval (5 or 8)
  -> build, attest (7)
```

The first stage that fails ends the run with its code, so a compromised package or a wrong test command
fails before any model or holdout secret is used.

## One build, three identities

One word, "build", named three things; it now has three tiers, each with its own name (decisions 51 and 60).

| Tier | Name | What it identifies | Where it lives |
| --- | --- | --- | --- |
| 1 | **`buildId`** | the compiled build: the `manifestHash` of the build manifest (#1461); in unattested dev mode the fallback is `sha256(snapshotHash + workflowConfigHashes)` | on records, health, logs; keys the monotonic `buildSequence` in `agboss_builds` |
| 2 | **`snapshotHash`** | the compatibility snapshot of `describe --json` (#1465, `snapshotFormatVersion: 2`): what must be compatible for a resting execution to continue | deduplicated in `agboss_snapshots` |
| 3 | **`configHash`** | one workflow's structure and prompts — strictly per workflow | inside snapshots and evals; in records of 0.1.1 |

- A prompt or code edit gives a new `buildId` and a higher `buildSequence` even when `snapshotHash` is the
  same, so a rollback and a deployment always order.
- `buildSequence` is monotonic and belongs to a `buildId`, not to a `snapshotHash`.
- A rollback is `agboss snapshots activate --build <buildId>`: that build's `buildSequence` becomes the highest. What
  the store holds — each snapshot with its builds and the executions resting at each point — is
  `agboss snapshots export`, the file `agboss check --against` reads (#1465, ADR-0043).
- **`modelSnapshot`** is a different thing: the version of a model a provider pins or reports (#1461,
  decision 63). The word "snapshot" alone means the compatibility snapshot (tier 2).

```text
buildId        sha256 of agboss.manifest.json          "which build produced this record"
snapshotHash   hash of the describe --json snapshot    "can a resting execution continue here"
configHash     hash of one workflow's configuration    "did this workflow's structure change"
```

## What a case says: expected, observed, variants

- **`expected`** — what a case asserts, and so what the gate decides on. It holds
  `{ finish, expectedStatus, route, output, tools, pauses, retrieval, judges }` and is part of the case's
  protected surface (decision 52).
- **`observed`** — what a trace or a cassette showed, kept apart from what a draft proposes to expect.
  It gates nothing and is never part of a surface unless a person promotes it into `expected` (agreed on
  10 November, #870, #865).
- **`VariantRelation`** — how a variant's result relates to its source case; a closed union:
  `SameRoute`, `SameDecision`, `MustClarify`, `ExpectedRoute(Target)`, `ExpectedFinish(Finish)`,
  `Custom(fn)` (#862).
- **draft / approved / stale / retired / orphaned** — the lifecycle of an item, derived from the ledger and
  never stored in the item (#870, #1467):

| State | Means |
| --- | --- |
| draft | no approval record: a machine made it, or a hand wrote it; it gates nothing |
| approved | the ledger holds a valid approval over its current surface hash |
| stale | it was approved and its surface changed since; it holds the gate until it is signed again |
| retired | it has a retirement record (`eval deprecate`) |
| orphaned | it was approved, was removed, and has no retirement record |

A case seeded from the cassette of a run that answered wrongly shows that answer as `observed` and expects
nothing from it (#870 AC4).

## Cohorts and slices

- **Cohort** — a named group of cases, identified by a **`CohortId`**, one namespace of the shape
  `<dimension>:<value>` (decisions 52 and 59). It is fed by the tags of a case, by
  `eval/failure-taxonomy.yaml` and `eval/labels`, and by `slices`. A case with no cohort is in the implicit
  cohort `"*"`.
- **`slices`** — optional, declarative extractors on `@EvalSuite`: statically type-checked primitive
  field paths over the `input`, `tenant` and `execution` DTOs. They are part of the suite's policy hash.
  A missing or `null` value maps to `<dimension>:_unset`; a slice that matches no approved case fails
  with `[eval.slice-empty]`; an intent change (#1449) is checked against the cohorts of the **base**
  branch, so a cohort cannot be redefined to launder a change.
- **Intent change** (#1449) — one shift of what the task means for some cohorts: a statement, a scope of cohorts
  and nodes, evidence, what it supersedes. One YAML file per change; it has no status — a draft until an
  approver signs it, and never edited once signed. A change of what is right (`expected`, `tools`, `pauses`,
  `retrieval`, `judges`, cohorts, a suite's bar, a retirement) is signed under one that covers the case's cohorts
  as the base branch signed them, never over an invariant.
- **`intentDriftSuspected`** — a note on a failed approved case whose cohort carries a draft intent change: the
  next step may be an intent change rather than a fix. It never makes a failure pass and is never in a baseline.
- **Slice tolerance** — `sliceTolerance`: how far a slice's pass rate may fall; `0` for an `invariant`.

```text
tags: [tenant-tier:enterprise, language:de]    -> cohorts  tenant-tier:enterprise, language:de
slices: input.language, tenant.plan            -> cohorts  language:de, plan:_unset (no plan on the tenant)
no tag and no slice                            -> cohort   "*"
```

## Gates

"Gate" named four things. They are written with their qualifier:

| Written as | Is |
| --- | --- |
| **the project gate** | Layer 3: `gate check` (static, `$0`, offline: repository, ledger, ratchet) and `gate run <trigger>` (the one CI orchestrator: `check`, `gate check`, `models`, `supply-chain`, `tests.command`, `eval`, `build`, attestation). Its policy is one protected file, `gates.yaml`, with gates by trigger: pull request, protected ref, release, schedule (decision 17) |
| **the Judge Gate** | whether a `@Judge` is reliable enough to decide: it is tested on approved fixtures before it gates anything |
| **`FastGate`** | the quick pass/fail on a pull request over the visible cases; it fails on an unwaived `Unstable` result |
| **an agent's quality gate** | an attempt-level check on one agent's answer (ADR-0006 and the judges) |

**Tolerances of the Judge Gate** (decisions 52 and 59), grounded in the 95 % rule of three: with zero errors
in *n* fixtures the upper bound of the error rate is about 3 / *n*.

| Trigger | Approved fixtures | Thresholds |
| --- | --- | --- |
| `protected`, `release` (attestation) | 10 `mustPass` + 10 `mustFail` + 10 `adversarial` = 30 | `TPR >= 0.90`, `TNR >= 0.90`, `adversarialPassRate === 1.00`, calibration `kappa >= 0.70` |
| pull request, local bootstrap | 3 + 3 + 3 = 9 | the same, with `[judge.low-fixture-confidence]` as a warning; `adversarialPassRate === 1.00` always (at `n = 3`, 2 of 3 warns and 3 of 3 passes) |

`judgeGateTtl` in `gates.yaml` bounds how long a Judge Gate result is reused; `0` on `protected`, `release`
and `schedule`, so a vendor's judge drift is never masked.

**Reference benchmark** (decision 52): `benchmarks/eval-scale-fixture` — a 10-node workflow, 20 suites of 250
cases (5,000 JSONL cases), one leaf-prompt edit, on a GitHub Actions `ubuntu-latest` runner with 4 vCPU. The
figures "more than 80 %" of replay saved (#863) and "under 50 ms" for an incremental check (#888, #997)
are read against it.

## Regression over k runs

A case run `k` times has a result per run; the words below say what a gate does with them (decisions 52 and 59).

| Word | Means | Exit |
| --- | --- | --- |
| **`Regressed`** | a stable `pass^k` went from true to false; or a suite or slice `passRate` fell past `sliceTolerance` (`0` for an `invariant`); or a Pareto breach: `maxCostDelta` with its mandatory `maxTokenDelta` twin, `maxLatencyDelta`, `maxRetryRate` | 5 |
| **`Unstable`** | `0 < passed < planned`: reported explicitly; fails `FastGate` unless waived (#1466 AC7) | |
| **`New`** | no baseline entry: passes on its absolute assertions | |
| **`Changed`** | the baseline entry is stale against the current surface: fails `gate check` | 7 |
| **`Removed`** | the entry is gone: fails as `orphaned` unless retired by a signed `eval deprecate` | 7 |

Two limits are never mixed. **Pareto tolerances** decide whether a *pull request* passes against the
baseline. The **ratchet** decides whether a *baseline commit* may be unsigned: only when it is strictly
non-worsening (see [the trust model](#the-trust-model)).

## The trust model

Written in full in [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface).

- **Protected surface** — everything that can change the gate's verdict, in four kinds of item: a case, a
  suite policy, a judge, and the project's own policy (`gates.yaml`). Each has a **surface hash** of its
  meaning, not of its file's bytes (#1466). A case, a suite policy and a judge also have a **source digest**
  (`sourceDigest`): the digest of their TypeScript source read as text, with the closure of what it refers to
  and the data files it names — components (`@Agent`, `@Tool`, …) are opaque markers there — so the gate of a pull
  request can check them with none of the pull request's code run (#1467, [ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface)).
  A signature of those three kinds binds both hashes.
- **Approval ledger** — `eval/approvals.jsonl`: append-only, one **batch record** per line, one signature
  per touch of the key. Written *ledger* in this sense; the cost ledger is another thing.
- **Chain** — per item: an entry names the entries it replaces (`previousRecordIds`); only the **head**
  counts. A **fork** is two heads of one item, closed by one new entry that names both.
- **Signers' registry** — `signers.jsonl`: an append-only chain, each record signed by an approver the
  registry already holds. Roles: **approver**, **custodian** (holdout, #1468), **attester** (CI's own key,
  only for build attestations and protected-branch eval caches).
- **`registryGenesisHash`** — the fingerprint of the registry's first record; pinned outside the
  repository. `AGBOSS_SIGNERS_CHECKPOINT=<seq>:<recordHash>` (a sequence and the hash of its record) blocks a rollback or a fork of the registry.
- **`retire` and `revoke`** (of a *signer*) — retire is a normal rotation: earlier approvals and
  attestations stay valid, later lines signed by the key are refused (`ledgerCutoffDigest`). Revoke is for a
  compromised key: its active approvals turn stale, its attestations are rejected, and the entry must
  co-revoke or reaffirm every signer the key added. This is not **`eval deprecate`**, which retires an
  *item* of the ledger.
- **Ratchet** — a baseline that got stricter than on its base branch needs no signature; one that got weaker
  is a signed item. Unsigned `--save-baseline` passes only when no discrete metric worsens and the
  continuous ones stay within **`ratchetNoiseFloor`** of the last signed anchor, measured over the cases both
  have: default `cost: 3%`, `tokens: 3%`, `latency: 15%`. A time-boxed loosening is an **active waiver**,
  checked on every later run until the metric is restored or a new record supersedes it.
- **Attestation** — the `attester`'s signature over the build manifest (`agboss.build-attestation.v1`),
  issued by `gate run protected` or `gate run release`, verified offline at start.
- **Holdout** — hidden cases kept in custody outside the working tree, run only on protected `release` and
  `schedule` gates inside a query budget, pinned by an immutable `holdoutReference`. Only the gap between the
  visible and the hidden set leaves it. The visible fixtures of a judge are a different thing: see
  [Words that meant two things](#words-that-meant-two-things).
- **Day 0** — a project with no baseline yet and no signing: nothing is refused. It ends with the first
  baseline, and introducing the first baseline needs initialised signing.

```json
{ "batchId": "…", "registryGenesisHash": "…", "signer": "…", "timestamp": "…",
  "entries": [ { "recordId": "…", "itemId": "…", "itemKind": "case", "surfaceHash": "…",
                 "sourceDigest": "…", "previousRecordIds": ["…"], "changeKind": "structural" } ] }
```

The SSHSIG namespaces keep one key's signatures from being used in another role:
`agboss.approval.v1`, `agboss.signers.v1`, `agboss.build-attestation.v1`, `agboss.eval-cache.v1` and
`agboss.holdout.v1`.

## Words that meant two things

The collisions listed by #1480, and the way each is written in the issues of the release. Where #1480 asks
for a qualifier or a rename and gives no new name, the qualifier already in use is the one here.

| Word | Written as | Is |
| --- | --- | --- |
| gate | the project gate · the Judge Gate · `FastGate` · an agent's quality gate | see [Gates](#gates) |
| ledger | the approval ledger · the cost ledger | signed approvals of items (#1467) · spend of an application (FinOps) |
| manifest | the build manifest · a node's dependency manifest | `agboss.manifest.json` (#1461) · what a node's cached result depends on (#863) |
| snapshot | the compatibility snapshot · what an undo reads · VCR's `__snapshots__` · **`modelSnapshot`** | tier 2 of the build identity · a step's state for its undo · recorded model replies · a provider's pinned or observed model version |
| registry | the signers' registry · the rule-code registry | `signers.jsonl` · the table of diagnostic codes |
| draft | a draft case · a generated test | a case with no approval · what `generate test` emits |
| build | `buildId` · `snapshotHash` · `configHash` | see [One build, three identities](#one-build-three-identities) |
| holdout | the holdout set · a judge's held-out fixtures | hidden cases in custody (#1468) · fixtures a judge is not tuned on (#871) |
| retire | retire a signer · retire an item | `signers retire` · `eval deprecate` |

## Command domains

Uniform: one level, `<domain> <verb>`, `kebab-case` (decision 53). A domain is an operational area.

| Domain | Verbs |
| --- | --- |
| `check` | `--against`, `--sync-only` (no `--strict`: decision 16, and not on `dev` either: decision 74) |
| `describe`, `explain`, `build` | — |
| `generate` | `workflow`, `agent`, `router`, `arbiter`, `tool`, `action`, `service`, `channel`, `guardrail`, `pii-policy`, `mcp`, `rag`, `openapi`, `judge`, `eval-suite`, `eval-case`, `test --missing` |
| `run` | `--pause …` |
| `gate` | `check`, `run` |
| `eval` | `status`, `plan`, `run`, `show`, `diff`, `ui`, `seed`, `seed-judge`, `variants`, `review`, `approve`, `deprecate`, `calibrate`, `rescore-baseline`, `score-traces`, `mine-traces`, `extract-cases`, `migrate-cases`, `prune-cache`, `coverage`, `surfaces`, `find-provenance` (stretch: `curate`, `matrix`, `shadow-replay`) |
| `signers` | `init`, `reset`, `pin`, `add`, `retire`, `revoke`, `list` |
| `holdout` | `status`, `burn`, `rotate`, `verify` |
| `holds` | `list`, `lift`, `cancel` |
| `snapshots` | `export`, `activate --build <buildId>` |
| `executions` | `export` |
| `erase` | `tenant`, `owner`, `thread`, `actor`, `status` |
| `skills` | `sync`, `status`, `update` |
| `db` | `migrate`, `status`, `check` |
| `migrate` | `imports` (`migrate db` is the old name of `db migrate` and warns) |

The table has the domains of 0.1.2 and `db`; every command, those added later included, is on [CLI](CLI).

Every leaf command declares, in a self-describing `CommandSpec` (#1494, decision 78): a category, a
description, copyable examples, its layer, its cost (`free` or `llm`), whether it uses the network, mutates
or is interactive, whether it is `humanOnly`, its exit codes and its environment variables. A failure is an
`Envelope.error` that carries `code`, `exitCode`, `message` and, when there is one, the `hint` and the
`nextCommand`.

## Conventions no issue states once

- A limit **in tokens** beside every limit in **spend**: a provider with no price never reaches a spend limit.
- A provider with **every model flag**: there is no default provider.
- `--json` on every command that reports; the exit code is the layer ([Exit codes 0–10](#exit-codes-010)).
- State files live in the project's gitignored `.agboss/` (`cli.sqlite`, `eval-cache/`, `types.d.ts`,
  `schemas/`), with `--ephemeral` and `--state-dir`; tracking `.agboss/` state or cache in git fails
  `gate check` (decision 53). Eval data lives in `eval/` and `eval-suites/`.
- **Text from production** is off by default; when asked for it is printed in a marked envelope that names
  its origin (decision 18).
- Names are full English words, British spelling, codes in `kebab-case` (decision 76): `outputDirectory`,
  `holdoutReference`, `previousRecordIds`, `anonymise`.

## Not settled yet

Said here so no page treats them as settled:

- **Canary suite** — named by the spec and defined in #1479, a stretch issue: how it is declared, run and
  kept. It is not a term of the foundation of 0.1.2.
- **Coverage** — `eval coverage` unions the coverage of workflow and component suites and tells which nodes
  are live-evaluated, replayed or blind (#867). The test gate tells that a test exists and is not empty;
  neither says the test is good.
