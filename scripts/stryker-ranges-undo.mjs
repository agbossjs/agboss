// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `undo-unknown` shard (split from `undo`). */
export function undoUnknownShard() {
  return {
    configFile: "vitest.mutation-undo-unknown.config.ts",
    mutate: [
      "src/flow/runtime/compensation/unknown-effects.ts",
      "src/flow/runtime/compensation/durable-order.ts",
      "src/flow/runtime/compensation/held-undo.ts",
    ],
  };
}

/** The `undo-entries` shard (split from `undo`). */
export function undoEntriesShard() {
  return {
    configFile: "vitest.mutation-undo-entries.config.ts",
    mutate: [
      "src/flow/runtime/compensation/visit-entries.ts",
      "src/flow/runtime/compensation/checkpoint-entries.ts",
      "src/flow/runtime/compensation/entries-below.ts",
      "src/flow/runtime/compensation/visit-facts.ts",
      "src/flow/runtime/compensation/step-place.ts",
      "src/flow/runtime/compensation/lost-step.ts",
    ],
  };
}

/** The `undo-core` shard (split from `undo`). */
export function undoCoreShard() {
  return {
    configFile: "vitest.mutation-undo-core.config.ts",
    mutate: [
      "src/flow/runtime/compensation/unwinding-marks.ts",
      "src/flow/runtime/compensation/registry.ts",
      "src/flow/runtime/compensation/undo.ts",
      "src/flow/runtime/compensation/undo-timeout.ts",
      "src/flow/runtime/compensation/undo-action.ts",
      "src/flow/runtime/compensation/undo-lease.ts",
    ],
  };
}
