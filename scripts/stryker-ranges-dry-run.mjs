/** The Stryker ranges of the `dry-run` shard of `packages/agboss/stryker.config.mjs`. */

/**
 * The `dry-run` shard (#1620, ADR-0046) of `stryker.config.mjs`: what a dry run answers instead of a write — the
 * seam list that fails closed, the scope and its report, the Idempotency and step answers, the pause policy, the
 * overlay stores and the synthesized outputs. A mutant that lets a write through is a simulation that charges.
 */
export function dryRunShard() {
  return {
    configFile: "vitest.mutation-dry-run.config.ts",
    mutate: [
      "src/app/dry-run-registry.ts",
      "src/app/simulate-types.ts",
      "src/core/error-families/simulation-errors.ts",
      "src/app/dry-run-scope.ts",
      "src/app/dry-run-seams.ts",
      "src/app/dry-run-service.ts",
      "src/app/dry-run-refusing.ts",
      "src/app/dry-run-step.ts",
      "src/app/dry-run-pause.ts",
      "src/app/dry-run-dto.ts",
      "src/app/dry-run-json-schema.ts",
      "src/app/dry-run-answers.ts",
      "src/app/dry-run-stores.ts",
      "src/app/thread-turns.ts",
      "src/app/dry-run-file-stores.ts",
      "src/components/dry-tool.ts",
      "src/flow/runtime/runners/dry-action.ts",
      "src/application/dry-run-execute.ts",
      "src/application/dry-run-host.ts",
    ],
  };
}
