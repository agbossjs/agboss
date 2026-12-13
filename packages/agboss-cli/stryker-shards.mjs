import { readFileSync } from "node:fs";
import { URL } from "node:url";

/**
 * The mutation shards of the CLI (#1048, #1485, #1467): each is the code of one claim the CLI makes, its `mutate`
 * list and the vitest config of the tests that kill its mutants, as `packages/agboss/stryker.config.mjs` has them for
 * the core. Kept apart from `stryker.config.mjs` so that the readers of the shards (`scripts/mutation-shards.mjs`,
 * `tests/docs/mutation-shard-coverage.test.ts`) read them without preparing a sandbox. A shard's name in CI and in
 * `scripts/stryker-timeouts-ms.mjs` is `cli-<name>`; `MUTATION_SHARD` takes either. A file of `src/` in no shard is
 * named, with its reason, in `tests/docs/non-sharded-src.ts`.
 */

/** A top-level function of `file` as a Stryker range: from its first line to the `}` at column 0. */
function functionOf(file, firstLine) {
  const lines = readFileSync(new URL(file, import.meta.url), "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith(firstLine));
  const end = start + lines.slice(start).findIndex((line) => line === "}");
  if (start < 0 || end < start) throw new Error(`${file}: ${firstLine} not found`);
  return `${file}:${String(start + 1)}-${String(end + 1)}`;
}

export const SHARDS = {
  // `agboss run`'s stream path (#1048): the stream listener that prints, the text it keeps (a retracted step is gone),
  // the answer printed from the result when the kept text is not it, and the resumed runs that stream to the same
  // terminal (#1123)
  stream: {
    configFile: "vitest.mutation-stream.config.ts",
    mutate: [
      "src/cli/kept-text.ts",
      "src/cli/tty-guard.ts",
      "src/cli/cli-sqlite.ts",
      "src/cli/cli-sqlite-entry.ts",
      "src/cli/run-context.ts",
      "src/cli/run-pause.ts",
      "src/cli/run-pause-flags.ts",
      "src/cli/shell-quote.ts",
      functionOf("src/cli/approve.ts", "export function unstreamedAnswer("),
      functionOf("src/cli.ts", "function streamTo("),
    ],
  },
  // #1485: what decides that an `@agboss/*` package is the framework's own build — the lockfile readers, the claims a
  // statement must make, the Sigstore glue, the stage and its signed exceptions. A claim that is not checked is a
  // compromised package that passes the gate. `network-ports.ts` only declares the two ports the stage's network
  // calls go through and is reviewed in `tests/docs/non-sharded-src.ts`
  "supply-chain": {
    configFile: "vitest.mutation-supply-chain.config.ts",
    mutate: ["src/supply-chain/*.ts", "!src/supply-chain/network-ports.ts"],
  },
  // #1467, ADR-0038, Decision 125: the positive grammar of the static source digest — what a case's, suite's or judge's
  // code may say and still be digested (kinds, names, declarations, expressions, the framework's and the bare names):
  // a mutant no test kills widens the subset, and code outside it is run by a pull request's gate instead of deferred
  "source-digest-grammar": {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/eval/source-digest/{grammar,grammar-*,bare-names,framework-names,opaque,unvouched,sourced,types}.ts",
    ],
  },
  // #1467, ADR-0038: the closure walk the digest stands on and the resolution under it: a mutant no test kills is a
  // way to change what a case reaches and keep its digest
  "source-digest-closure": {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/analysis/{ambient,source-config,closure-barrels,closure-entry,closure-imports,closure-types,module-graph,normalize-types,present,source-digest,source-project,components}.ts",
      "src/cli/project-source.ts",
      "src/analysis/closure.ts",
      "src/analysis/closure-text.ts",
      "src/analysis/closure-walk.ts",
      "src/analysis/closure-whole.ts",
      "src/analysis/resolution.ts",
      // the memo of a node's normalized text, the one part of the normalizer this shard added
      functionOf("src/analysis/normalize.ts", "const NORMALIZED = new WeakMap"),
    ],
  },
  // #1467, ADR-0038: the digests of cases, suites, datasets and judges — the analyzer that holds an approval to its
  // source with none of the pull request's code run
  "source-digest": {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/eval/source-digest/{static-digests,suite-*,dataset-digests,judge-digests,data-files}.ts",
    ],
  },

  // #1467, #1485: the CLI's part of the baselines (what a run's baseline keeps, merges, ratchets, waives and reads
  // back) and of `eval run --affected` (which suites a change can have touched): a baseline wrongly read or a suite
  // wrongly called unaffected lets a regression through the gate
  "trust-baseline": {
    configFile: "vitest.mutation-trust-baseline.config.ts",
    mutate: [
      "src/eval/affected-baseline.ts",
      "src/eval/affected-cli.ts",
      "src/eval/affected.ts",
      "src/eval/baseline-advisory.ts",
      "src/eval/baseline-compact.ts",
      "src/eval/baseline-gate.ts",
      "src/eval/baseline-merge.ts",
      "src/eval/baseline-plan.ts",
      "src/eval/baseline-presence.ts",
      "src/eval/baseline-ratchet.ts",
      "src/eval/baseline-read.ts",
      "src/eval/baseline-refusals.ts",
      "src/eval/baseline-save.ts",
      "src/eval/baseline-schema.ts",
      "src/eval/baseline-waivers.ts",
      "src/eval/baseline.ts",
      "src/eval/judge-changed.ts",
    ],
  },
  // #1466, #1467, #1485: what the gate reads outside the code — the project's policy area, the runtime and node
  // identities an approval is bound to, the source context, SSH signing, the trust store and the signers' registry the
  // CLI keeps, the Judge Gate's trust and fixtures, the gates' policy and the pull request's checkout (never run)
  "trust-policy": {
    configFile: "vitest.mutation-trust-policy.config.ts",
    mutate: [
      "src/cli/gates-policy.ts",
      "src/cli/pr-checkout.ts",
      "src/eval/judge-fixtures-files.ts",
      "src/eval/judge-gate-errors.ts",
      "src/eval/judge-gate-fixtures.ts",
      "src/eval/judge-gate-trust.ts",
      "src/eval/node-digest.ts",
      "src/eval/policy-area.ts",
      "src/eval/policy-files.ts",
      "src/eval/policy-git.ts",
      "src/eval/project-policy.ts",
      "src/eval/project-root.ts",
      "src/eval/review-list.ts",
      "src/eval/runtime-identity.ts",
      "src/eval/signers-cli.ts",
      "src/eval/signers-handle.ts",
      "src/eval/signers-init.ts",
      "src/eval/signers-registry.ts",
      "src/eval/source-context.ts",
      "src/eval/ssh-sign.ts",
      "src/eval/trust-store.ts",
    ],
  },
  // #1467, #1485: the approvals' commands (approve, waive, deprecate, intent, review, surfaces, seed, fixtures, find
  // provenance, signers pin, migrate-cases) and the files they write: a signature on the wrong thing, or a refusal
  // that does not fire, is an approval nobody gave
  "trust-approvals": {
    configFile: "vitest.mutation-trust-approvals.config.ts",
    mutate: [
      "src/eval/application-identity.ts",
      "src/eval/approve-analysis.ts",
      "src/eval/approve-cli.ts",
      "src/eval/approve-intent.ts",
      "src/eval/approve-items.ts",
      "src/eval/approve-waiver.ts",
      "src/eval/calibrate-cli.ts",
      "src/eval/calibrate-files.ts",
      "src/eval/calibrate-live.ts",
      "src/eval/deprecate-cli.ts",
      "src/eval/find-provenance-cli.ts",
      "src/eval/intent-attribution.ts",
      "src/eval/intent-files.ts",
      "src/eval/judge-fixtures-cli.ts",
      "src/eval/migrate-cases-files.ts",
      "src/eval/migrate-cases-holdout-files.ts",
      "src/eval/migrate-cases-holdout-report.ts",
      "src/eval/migrate-cases-holdout.ts",
      "src/eval/migrate-cases-seal.ts",
      "src/eval/migrate-cases-transform.ts",
      "src/eval/review-cli.ts",
      "src/eval/seed-judge-cli.ts",
      "src/eval/variants-cli.ts",
      "src/eval/signers-pin.ts",
      "src/eval/suite-surfaces-cli.ts",
      "src/eval/surfaces-cli.ts",
      "src/eval/target-identity.ts",
    ],
  },
  // #1464, #1467, #1485, #1468, #866: the gate's own run — its stages and stops, the eval stage (plan, stage, drift,
  // the suites' settlement), the holdout in custody, and what `check` reads of the approvals
  "trust-gate-run": {
    configFile: "vitest.mutation-trust-gate-run.config.ts",
    mutate: [
      "src/cli/base-project.ts",
      "src/cli/check-approvals-source.ts",
      "src/cli/check-approvals.ts",
      "src/cli/check-retention.ts",
      "src/cli/gate-build.ts",
      "src/cli/gate-check-data.ts",
      "src/cli/gate-check.ts",
      "src/cli/gate-command.ts",
      // the eval stage of `gate run` — the plan that turns the policy into the run's mode, suites, limits and
      // refusals, the stage that runs it and keeps each layer's exit code, the holdout seam that fails closed
      "src/cli/gate-eval-blind.ts",
      "src/cli/gate-eval-holdout.ts",
      "src/cli/gate-eval-plan.ts",
      "src/cli/gate-eval-remaining.ts",
      "src/cli/gate-eval-stage.ts",
      "src/cli/gate-pending.ts",
      "src/cli/gate-run-data.ts",
      "src/cli/gate-run.ts",
      "src/cli/gate-stage.ts",
      "src/cli/gate-stop.ts",
      "src/cli/gate-supply-chain.ts",
      "src/cli/gate-tests-stage.ts",
      "src/cli/gate-tests.ts",
      "src/eval/drift-cli.ts",
      "src/eval/judge-gate-cli.ts",
      "src/eval/run-all-settle.ts",
      "src/eval/run-all.ts",
      "src/gate.ts",
      // #1468: the holdout in custody — the store and the level a verb reads under, the status and the checks of the pins, the
      // custodian's burn and rotate, the gate's holdout step and the seam the eval stage asks it through: a check that is
      // skipped is a hidden case run where it must not be, or a budget that is not spent
      "src/eval/holdout-*.ts",
      // runs only in the child process, which a mutant of this process does not reach: reviewed in `tests/docs/non-sharded-src.ts`
      "!src/eval/holdout-child.ts",
    ],
  },
  // #1476: `agboss eval matrix` — the one cap every profile draws on and what it does to the profiles (a profile it cut short
  // or never started is a failure and is never compared), where a candidate stands against the base, the report and the
  // table, the profiles taken, the judge's family per profile: a mutant no test kills is a matrix that spends past its cap or
  // compares a profile that did not finish
  "eval-matrix": {
    configFile: "vitest.mutation-eval-matrix.config.ts",
    mutate: [
      "src/eval/matrix-budget.ts",
      "src/eval/matrix-family.ts",
      "src/eval/matrix-lines.ts",
      "src/eval/matrix-pareto.ts",
      "src/eval/matrix-profiles.ts",
      "src/eval/matrix-report.ts",
      "src/eval/run-matrix.ts",
    ],
  },
  // #1477: `agboss eval shadow-replay` — the cap it refuses to run without, the report (the breakdown, the groups, the totals)
  // and its budget failure, the lines a person reads: a mutant no test kills is a replay that runs uncapped, a cut replay
  // that exits 0, or a report that miscounts a divergence (the engine's frozen world is the core's shard `shadow`)
  "eval-shadow": {
    configFile: "vitest.mutation-eval-shadow.config.ts",
    mutate: [
      "src/eval/shadow-judges.ts",
      "src/eval/shadow-lines.ts",
      "src/eval/shadow-options.ts",
      "src/eval/shadow-report.ts",
    ],
  },
  // #726: the eval gates — the model-switch gate's verdicts over the matrix and the shadow report (a report that is no
  // evidence must block), the period spend ledger (a reservation, its settlement, the clamp, the race between two runs) and
  // its stores, the notifications: a mutant no test kills is a regressed switch that passes, a period spent past its limit,
  // or a drift issue opened twice
  "eval-gates": {
    configFile: "vitest.mutation-eval-gates.config.ts",
    mutate: [
      "src/cli/check-period-budget.ts",
      "src/cli/gate-eval-gated.ts",
      "src/cli/gate-model-switch-input.ts",
      "src/cli/gate-model-switch.ts",
      "src/cli/gate-notify-github.ts",
      "src/cli/gate-notify-text.ts",
      "src/cli/gate-notify.ts",
      "src/cli/gate-period-budget.ts",
      "src/cli/gate-period-caps.ts",
      "src/cli/gate-stage-spend.ts",
      "src/cli/gates-policy-lines.ts",
      "src/eval/model-switch-gate.ts",
      "src/eval/period-spend-ledger.ts",
      "src/eval/period-spend-store.ts",
    ],
  },
  // #1558: `agboss eval triage` — the precheck order that locks an invariant into regression, the clusters, the closed
  // questions and the plan hash that binds an answer to them, the answers' checks and the drafts they make: a mutant no test
  // kills is an invariant offered as an intent change, a "not sure" taken for a yes, a statement invented or an answer
  // applied to another plan
  "eval-triage": {
    configFile: "vitest.mutation-eval-triage.config.ts",
    mutate: [
      "src/eval/triage-answers.ts",
      "src/eval/triage-apply.ts",
      "src/eval/triage-clusters.ts",
      "src/eval/triage-drafts.ts",
      "src/eval/triage-questions.ts",
      "src/eval/triage-write.ts",
    ],
  },
};
