/** The Stryker ranges of the `fork` shard of `packages/agboss/stryker.config.mjs`. */

/**
 * The `fork` shard (#1621) of `stryker.config.mjs`: the state a fork starts from — which visits of a kept
 * execution can be forked from, the scope and the outdated values right before one, the counters and the failure its
 * side path took in —, whose thread it may be read of, the surrogates and the memory it gets, the overrides, the kept
 * answers, what the source did that a live fork can reach again, and the refusals before any model call. A mutant here is a
 * fork that runs on a wrong state: a value of the future in its scope, an upstream step run again and paid for twice, a forged record or a
 * person's approval of another execution acted on, a write made twice that nobody was told of.
 */
export function forkShard() {
  return {
    configFile: "vitest.mutation-fork.config.ts",
    mutate: [
      "src/core/error-families/fork-errors.ts",
      "src/core/error-families/fork-error-specs.ts",
      "src/app/fork-visits.ts",
      "src/app/fork-project.ts",
      "src/app/fork-counters.ts",
      "src/app/fork-rehydrate.ts",
      "src/app/fork-request.ts",
      "src/app/fork-source.ts",
      "src/app/fork-surrogates.ts",
      "src/app/fork.ts",
      "src/app/fork-effects.ts",
      "src/app/fork-source-effects.ts",
      "src/app/fork-checkpoint.ts",
      "src/app/fork-live.ts",
      "src/app/fork-line.ts",
      "src/app/fork-overlays.ts",
      "src/app/fork-override-targets.ts",
      "src/app/fork-replay.ts",
      "src/app/fork-thread.ts",
      "src/app/overlaid-deps.ts",
      "src/app/fork-record-shape.ts",
      "src/app/fork-places.ts",
      "src/app/fork-skipped.ts",
      "src/app/fork-hidden.ts",
      "src/app/fork-graph.ts",
      "src/app/fork-trust.ts",
      "src/app/fork-approvals.ts",
      "src/app/fork-audit.ts",
      "src/app/fork-contexts.ts",
      "src/app/fork-provenance.ts",
      "src/infrastructure/record-seal.ts",
      "src/run/graph-proof.ts",
      "src/run/fork-run.ts",
      "src/application/kept-execution-calls.ts",
    ],
  };
}
