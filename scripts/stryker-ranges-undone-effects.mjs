// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `undone-effects-undo` shard (split from `undone-effects`). */
export function undoneEffectsUndoShard() {
  return {
    configFile: "vitest.mutation-undone-effects-undo.config.ts",
    mutate: [
      "src/infrastructure/effect-undo.ts",
      "src/infrastructure/effect-undo-read.ts",
      "src/infrastructure/in-memory-effect-undo.ts",
    ],
  };
}

/** The `undone-effects-writer` shard (split from `undone-effects`). */
export function undoneEffectsWriterShard() {
  return {
    configFile: "vitest.mutation-undone-effects-writer.config.ts",
    mutate: [
      "src/infrastructure/attempt-owner.ts",
      "src/infrastructure/fenced-effect-writer.ts",
      "src/infrastructure/stored-effects.ts",
      "src/infrastructure/in-memory-effect-expiry.ts",
    ],
  };
}

/** The `undone-effects-verdict` shard (split from `undone-effects`). */
export function undoneEffectsVerdictShard() {
  return {
    configFile: "vitest.mutation-undone-effects-verdict.config.ts",
    mutate: [
      "src/flow/runtime/compensation/undo-asks.ts",
      "src/flow/runtime/compensation/undo-choice.ts",
      "src/flow/runtime/compensation/undo-guard.ts",
      "src/flow/runtime/compensation/undo-left.ts",
      "src/flow/runtime/compensation/undo-marks.ts",
      "src/flow/runtime/compensation/undo-owner.ts",
      "src/flow/runtime/compensation/undo-person.ts",
      "src/flow/runtime/compensation/undo-target.ts",
      "src/flow/runtime/compensation/undo-verdict.ts",
    ],
  };
}

/** The `undone-effects-flow` shard (split from `undone-effects`). */
export function undoneEffectsFlowShard() {
  return {
    configFile: "vitest.mutation-undone-effects-flow.config.ts",
    mutate: [
      "src/app/fenced-scope.ts",
      "src/app/outbound-call-maker.ts",
      "src/app/outbound-call-reliance.ts",
      "src/flow/context/effect-makers.ts",
      "src/flow/context/keyed-effects.ts",
      "src/flow/runtime/compensation/foreign-effects.ts",
      "src/flow/runtime/compensation/mixed-kept.ts",
      "src/flow/runtime/compensation/mixed-steps.ts",
      "src/flow/runtime/compensation/output-needed.ts",
      "src/flow/runtime/compensation/skipped-undo.ts",
      "src/flow/runtime/compensation/step-effects.ts",
    ],
  };
}
