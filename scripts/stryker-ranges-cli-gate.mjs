/** The Stryker ranges of the `trust-gate-run` shard of `packages/agboss-cli/stryker-shards.mjs`. */

/**
 * The gate's own run (#1464, #1467, #1485, #1468, #866): its stages and stops, the eval stage (plan, stage, drift, the
 * suites' settlement), the holdout in custody, the verdict summary (#1629), and what `check` reads of the approvals.
 */
export function trustGateRunShard() {
  return {
    configFile: "vitest.mutation-trust-gate-run.config.ts",
    mutate: [
      "src/cli/base-project.ts",
      "src/cli/check-approvals-source.ts",
      "src/cli/check-approvals-moved.ts",
      "src/cli/check-approvals.ts",
      "src/cli/check-retention.ts",
      "src/cli/gate-build.ts",
      "src/cli/check-model-pins.ts",
      "src/cli/gate-check-data.ts",
      "src/cli/gate-check.ts",
      "src/cli/gate-command.ts",
      // the eval stage of `gate run` — the plan that turns the policy into the run's mode, suites, limits and
      // refusals, the stage that runs it and keeps each layer's exit code, the holdout seam that fails closed
      "src/cli/gate-eval-blind.ts",
      "src/cli/gate-eval-holdout.ts",
      "src/cli/gate-eval-plan.ts",
      "src/cli/gate-eval-remaining.ts",
      "src/cli/gate-eval-run.ts",
      "src/cli/gate-eval-stage.ts",
      "src/cli/gate-next-command.ts",
      "src/cli/gate-pending.ts",
      "src/cli/gate-problems.ts",
      "src/cli/gate-run-data.ts",
      "src/cli/gate-run.ts",
      "src/cli/gate-stage.ts",
      "src/cli/gate-stop.ts",
      "src/cli/gate-supply-chain.ts",
      "src/cli/gate-summary-input.ts",
      "src/cli/gate-summary-types.ts",
      "src/cli/gate-summary-write.ts",
      "src/cli/gate-summary.ts",
      "src/cli/gate-tests-stage.ts",
      "src/cli/gate-tests.ts",
      "src/cli/gate-verdicts.ts",
      "src/cli/markdown-cells.ts",
      "src/eval/drift-cli.ts",
      "src/eval/judge-gate-cli.ts",
      // #1664: the certificates of the judges that score production: a stale one left, or a drifted one built, is a judge trusted unproven
      "src/eval/certify-cli.ts",
      "src/build-certificates.ts",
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
  };
}
