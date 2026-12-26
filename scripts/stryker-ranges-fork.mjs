// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `fork-state` shard (split from `fork`). */
export function forkStateShard() {
  return {
    configFile: "vitest.mutation-fork-state.config.ts",
    mutate: [
      "src/app/fork-counters.ts",
      "src/app/fork-visits.ts",
      "src/app/fork-project.ts",
      "src/app/fork-rehydrate.ts",
      "src/app/fork-checkpoint.ts",
      "src/app/fork-places.ts",
    ],
  };
}

/** The `fork-source` shard (split from `fork`). */
export function forkSourceShard() {
  return {
    configFile: "vitest.mutation-fork-source.config.ts",
    mutate: [
      "src/app/fork-source.ts",
      "src/app/fork-source-effects.ts",
      "src/app/fork-record-shape.ts",
      "src/app/fork-provenance.ts",
      "src/app/fork-graph.ts",
      "src/run/graph-proof.ts",
      "src/infrastructure/record-seal.ts",
    ],
  };
}

/** The `fork-exec` shard (split from `fork`). */
export function forkExecShard() {
  return {
    configFile: "vitest.mutation-fork-exec.config.ts",
    mutate: [
      "src/app/fork.ts",
      "src/app/fork-effects.ts",
      "src/app/fork-profile.ts",
      "src/app/fork-live.ts",
      "src/app/fork-line.ts",
      "src/app/fork-replay.ts",
      "src/app/fork-skipped.ts",
      "src/app/fork-hidden.ts",
      "src/app/fork-surrogates.ts",
      "src/run/fork-run.ts",
    ],
  };
}

/** The `fork-rules` shard (split from `fork`). */
export function forkRulesShard() {
  return {
    configFile: "vitest.mutation-fork-rules.config.ts",
    mutate: [
      "src/app/fork-overlays.ts",
      "src/app/fork-override-targets.ts",
      "src/app/overlaid-deps.ts",
      "src/app/fork-request.ts",
      "src/app/fork-thread.ts",
      "src/app/fork-trust.ts",
      "src/app/fork-approvals.ts",
      "src/app/fork-audit.ts",
      "src/app/fork-contexts.ts",
      "src/application/kept-execution-calls.ts",
      "src/core/error-families/fork-errors.ts",
      "src/core/error-families/fork-error-specs.ts",
    ],
  };
}
