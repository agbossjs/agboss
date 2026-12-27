/**
 * The Stryker ranges of the three `trust-gate-run-*` shards of `packages/agboss-cli/stryker-shards.mjs`
 * (split from `trust-gate-run`, which exceeded the 240-minute job limit).
 */

/**
 * Check, PR approvals, model pins, retention, build and certificates, tests, supply-chain, command spec, and gate
 * handler (#1464, #1467, #1485, #1664).
 */
export function trustGateRunChecksShard() {
  return {
    configFile: "vitest.mutation-trust-gate-run-checks.config.ts",
    mutate: [
      "src/build-certificates.ts",
      "src/cli/base-project.ts",
      "src/cli/check-approvals-moved.ts",
      "src/cli/check-approvals-source.ts",
      "src/cli/check-approvals.ts",
      "src/cli/check-model-pins.ts",
      "src/cli/check-retention.ts",
      "src/cli/gate-build.ts",
      "src/cli/gate-check-data.ts",
      "src/cli/gate-check.ts",
      "src/cli/gate-command.ts",
      "src/cli/gate-supply-chain.ts",
      "src/cli/gate-tests-stage.ts",
      "src/cli/gate-tests.ts",
      "src/gate.ts",
    ],
  };
}

/**
 * `gate run`, its stages and stops, the eval stage plan/run/stage, problems, verdicts, and summary (#1464, #1629).
 */
export function trustGateRunStagesShard() {
  return {
    configFile: "vitest.mutation-trust-gate-run-stages.config.ts",
    mutate: [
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
      "src/cli/gate-summary-input.ts",
      "src/cli/gate-summary-types.ts",
      "src/cli/gate-summary-write.ts",
      "src/cli/gate-summary.ts",
      "src/cli/gate-verdicts.ts",
      "src/cli/markdown-cells.ts",
    ],
  };
}

/**
 * The holdout in custody, drift, judge gate CLI, certify CLI, and `run-all` settlement (#1468, #866, #1664).
 */
export function trustGateRunHoldoutShard() {
  return {
    configFile: "vitest.mutation-trust-gate-run-holdout.config.ts",
    mutate: [
      "src/eval/certify-cli.ts",
      "src/eval/drift-cli.ts",
      "src/eval/judge-gate-cli.ts",
      "src/eval/run-all-settle.ts",
      "src/eval/run-all.ts",
      // #1468: the holdout in custody — the store and the level a verb reads under, the status and the checks of the pins, the
      // custodian's burn and rotate, the gate's holdout step and the seam the eval stage asks it through: a check that is
      // skipped is a hidden case run where it must not be, or a budget that is not spent
      "src/eval/holdout-*.ts",
      // runs only in the child process, which a mutant of this process does not reach: reviewed in `tests/docs/non-sharded-src.ts`
      "!src/eval/holdout-child.ts",
    ],
  };
}
