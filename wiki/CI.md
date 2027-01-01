# Continuous Integration and Gating

An AGBoss project runs its CI through one entry point — `agboss gate run <trigger>` — across four
triggers defined in `gates.yaml`: `pull-request`, `protected`, `release`, and `schedule` (the fifth gate, `model-switch`, is in
[Eval-Discipline](Eval-Discipline#the-model-switch-gate))
([ADR-0038](ADR-0038-Approval-is-a-signed-ledger-bound-to-the-protected-surface),
[ADR-0039](ADR-0039-Three-layers-the-language-compatibility-and-the-project-gate),
[ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies)). The shipped procedural skill
`.agents/skills/agboss-pipeline/SKILL.md` carries copyable templates for all four tiers.

## Two-tier GitHub repository protection

Because GitHub runs the workflow file from the pull request's own head commit on `on: pull_request`,
an untrusted PR could otherwise delete the Step 1 trust check. **Never switch to
`on: pull_request_target`** (pwn-request risk). Protect the workflow at one of two tiers:

1. **Recommended (Organizations / Enterprise)** — Configure a **GitHub Ruleset with a Required
   Workflow** (`Require workflows to pass before merging`) sourced from the base branch or a central
   repository so edits to `.github/workflows/` in a pull request cannot bypass Step 1.
2. **Baseline minimum (any repository)** — Enable **Branch Protection / Ruleset** on `main`
   (`Require status checks: agboss gate`, `Require a pull request before merging`, disallow direct
   pushes) **plus** `.github/CODEOWNERS` matching `.github/**` with **Require review from Code
   Owners** (`.github/**` is also part of the signed `project-policy` surface).
3. **Mandatory for both tiers** — Run `protected` and `release` workflows strictly on protected
   branches and tags with **GitHub Protected Environments** holding the `attester` and `holdout`
   secrets so they never reach a pull-request runner.

## The four CI tiers

| Trigger | Runs on | Trust & secrets | What `agboss gate run <trigger>` runs |
| --- | --- | --- | --- |
| `pull-request` | `on: pull_request` | `AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT` (public repo vars); **no** attester or holdout secrets | **Step 1 (base checkout, PR read as data):** `./node_modules/.bin/agboss gate run pull-request --pr ./pr --base "$BASE_SHA"` checks `signers.jsonl`, `eval/approvals.jsonl` (+ forks), `project-policy`, test presence, and `sourceDigest` of every case, suite policy, and judge with zero PR code execution. **Step 2 (`./pr`):** `npm ci --ignore-scripts` and `npx agboss gate run pull-request --base "$BASE_SHA"` with `agboss.eval-cache.v1`-attested cache restored read-only from `main`. |
| `protected` | Push to `main` (protected branch) | Protected Environment with `attester` key (`--attest-key`) | Runs `$0` `supply-chain` (`@agboss/*` Sigstore provenance) and unpinned model alias checks **before** tests/evals; runs visible stability evals and checks `holdoutMaxAge` without spending monthly holdout queries; saves attested `.agboss/eval-cache/`; runs `agboss build` and attests `[staging]` (or `prod` within `holdoutMaxAge`). |
| `release` | Protected release tags (`v*`) | Protected Environment with `attester` key + `AGBOSS_HOLDOUT_STORE` + `AGBOSS_HOLDOUT_CHECKPOINT` | Runs `supply-chain` + unpinned alias checks first (so a compromised package never burns a monthly holdout query), then `eval` with `holdout: true` and `replayCache: false` against the pinned immutable `holdoutReference` ([Eval Suites](Eval-Suites#the-hidden-set-the-holdout-in-custody-1468)), then `build` + `[prod]` attestation. |
| `schedule` | Cron on protected ref | Protected Environment with `AGBOSS_HOLDOUT_STORE` + `AGBOSS_HOLDOUT_CHECKPOINT` | Runs with `judgeGateTtl: 0` and `replayCache: false` to detect live model/provider drift (`driftMinSamples`) and holdout gap (`[eval.holdout-gap]`). |

## The job summary

Both steps of the pull-request gate append a Markdown verdict to `$GITHUB_STEP_SUMMARY` on their own, where a reviewer looks
first (`--no-summary` turns it off; `--summary <file>` writes a file instead, for another CI system).

- **Step 1** (`--pr ./pr`, *Trusted Base Verification*) is folded into a `<details>` block when it passes — the stages it left
  to step 2 are named in its line — and open when it fails, with every trust and ledger finding by code and item and the
  command that settles it (`eval review --list`, `eval approve --key <your-key> --item …`, `agboss explain <code>`).
- **Step 2** (*Candidate Stages*) shows the stage table, the failed cases per suite, how many each `FailureAttribution`
  holds (`judge-unreliable`, `eval.simulator-invalid`, `suspected-provider-drift`, `inconclusive`, `RegressionDetected`
  with its `intentDriftSuspected` count, `against-rewritten-expectation`, `unsigned-rewrite`) and, for each failed case, the
  exact next command (`agboss eval calibrate`, `eval triage`, `eval run --mode stability`, `eval approve`). At most 100
  cases are listed; the rest are counted.

The summary is built from names, codes and counts only: never a case's input or expectation, a judge's reason, an error's
message, an evidence text or a hidden case. It is written once the gate has settled, from the trusted workspace, so the pull
request's code cannot choose where it goes, and the job keeps `permissions: contents: read`: nothing is posted to the pull
request from a job that runs its code (a comment would need `pull-requests: write` there).

## Packaging and deploying an attested build

Never rebuild TypeScript inside the container image — doing so changes file hashes and invalidates
`agboss.manifest.json`. Package the attested `outputDirectory` (`dist/`) from CI with
`npm ci --omit=dev --ignore-scripts` (`developmentOnly` `@agboss/*` packages such as `@agboss/cli`
are pruned safely), mount the operator's `signers.jsonl` outside the writable build directory, and
set `AGBOSS_SIGNERS_ROOT`, `AGBOSS_SIGNERS_CHECKPOINT`, and `AGBOSS_SIGNERS_PATH` at runtime. Start
verifies the manifest, file digests, `@agboss/*` provenance, and active canonical profile offline
before serving traffic, so a `staging`-attested image cannot start in `prod`
([ADR-0042](ADR-0042-A-build-is-a-manifest-that-start-verifies)).

## See also

- [CLI](CLI#project-skills-for-coding-agents-305) — `agboss skills sync`, `agboss skills status`, and `agboss gate run`
- [Eval Suites](Eval-Suites) — baselines, replay cache attestation, holdout custody, and signed approvals
- [Judges And Quality Gates](Judges-And-Quality-Gates) — Judge Gate (`Bootstrap` vs `Strict`) and `eval rescore-baseline`
- [ADR-0043](ADR-0043-Resume-across-a-deployment-is-a-proof-between-two-snapshots) — live-snapshot compatibility (`agboss snapshots export`, `agboss check --against`)
