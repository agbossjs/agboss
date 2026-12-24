/** The Stryker ranges of the `fork` shard of `packages/agboss/stryker.config.mjs`. */

/**
 * The `fork` shard (#1621) of `stryker.config.mjs`: the state a fork starts from — which visits of a kept
 * execution can be forked from, the scope and the outdated values right before one, the counters and the failure its
 * side path took in — and the refusals before any model call. A mutant here is a fork that runs on a wrong state:
 * a value of the future in its scope, an upstream step run again and paid for twice.
 */
export function forkShard() {
  return {
    configFile: "vitest.mutation-fork.config.ts",
    mutate: [
      "src/core/error-families/fork-errors.ts",
      "src/app/fork-visits.ts",
      "src/app/fork-project.ts",
      "src/app/fork-counters.ts",
      "src/app/fork-rehydrate.ts",
      "src/app/fork-request.ts",
      "src/app/fork-source.ts",
      "src/app/fork-surrogates.ts",
      "src/app/fork.ts",
      "src/run/fork-run.ts",
      "src/application/kept-execution-calls.ts",
    ],
  };
}
