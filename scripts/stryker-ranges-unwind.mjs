// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `unwind-flow` shard (split from `unwind`, #1609). */
export function unwindFlowShard() {
  return {
    configFile: "vitest.mutation-unwind-flow.config.ts",
    mutate: [
      "src/flow/runtime/compensation/unwind.ts",
      "src/flow/runtime/compensation/unwind-settle.ts",
      "src/flow/runtime/compensation/join-unwind.ts",
    ],
  };
}

/** The `unwind-held` shard (split from `unwind-flow`, #1609). */
export function unwindHeldShard() {
  return {
    configFile: "vitest.mutation-unwind-held.config.ts",
    mutate: [
      "src/flow/runtime/compensation/held-entries.ts",
      "src/flow/runtime/compensation/child-unwind.ts",
      "src/flow/runtime/compensation/launching-step.ts",
    ],
  };
}

/** The `unwind-calls` shard (split from `unwind`). */
export function unwindCallsShard() {
  return {
    configFile: "vitest.mutation-unwind-calls.config.ts",
    mutate: [
      "src/app/compensation/calls-left.ts",
      "src/app/compensation/cut-off-steps.ts",
      "src/app/compensation/owed-undos.ts",
      "src/app/compensation/recorded-calls.ts",
      "src/app/compensation/undone-in-full.ts",
      "src/app/compensation/calls-told.ts",
    ],
  };
}

/** The `unwind-root` shard (split from `unwind`). */
export function unwindRootShard() {
  return {
    configFile: "vitest.mutation-unwind-root.config.ts",
    mutate: [
      "src/app/compensation/root-unwind.ts",
      "src/app/compensation/root-unwind-site.ts",
      "src/app/compensation/begun-parts.ts",
      "src/app/compensation/finish-check.ts",
      "src/app/compensation/finish-reversed.ts",
      "src/app/compensation/root-losses.ts",
      "src/app/compensation/step-loss.ts",
      "src/app/root-loss-take.ts",
    ],
  };
}

/** The `unwind-state` shard (split from `unwind`, #1609: tree unwind state). */
export function unwindStateShard() {
  return {
    configFile: "vitest.mutation-unwind-state.config.ts",
    mutate: [
      "src/app/compensation/tree-unwind-state.ts",
      "src/app/compensation/after-undo-look.ts",
      "src/app/compensation/tree-failures.ts",
      "src/app/compensation/undos-before-end.ts",
      "src/app/compensation/tree-undo-sites.ts",
      "src/app/lease-undos.ts",
      "src/app/tree-unwind.ts",
      "src/app/unwinding-takeover.ts",
    ],
  };
}

/** The `unwind-kept` shard (split from `unwind-state`, #1609: kept and held undo entries). */
export function unwindKeptShard() {
  return {
    configFile: "vitest.mutation-unwind-kept.config.ts",
    mutate: [
      "src/app/compensation/kept-entries.ts",
      "src/app/compensation/left-undone.ts",
      "src/app/held-stop-check.ts",
      "src/app/held-undo.ts",
      "src/app/kept-for-next.ts",
    ],
  };
}

/** The `unwind-steps` shard (split from `unwind`, #1609: step compensation). */
export function unwindStepsShard() {
  return {
    configFile: "vitest.mutation-unwind-steps.config.ts",
    mutate: [
      "src/flow/runtime/compensation/step-error-undo.ts",
      "src/flow/runtime/compensation/held-on-error.ts",
      "src/flow/runtime/compensation/begun-undo.ts",
      "src/flow/runtime/compensation/failed-at.ts",
      "src/flow/runtime/compensation/undo-names.ts",
      "src/flow/runtime/compensation/undone-entry.ts",
      "src/flow/runtime/compensation/stopped-tree.ts",
      "src/flow/runtime/compensation/completed-step.ts",
    ],
  };
}

/** The `unwind-launch` shard (split from `unwind-steps`, #1609: launch branches and visits). */
export function unwindLaunchShard() {
  return {
    configFile: "vitest.mutation-unwind-launch.config.ts",
    mutate: [
      "src/flow/runtime/failed-undo.ts",
      "src/flow/runtime/visit-handled.ts",
      "src/flow/runtime/bound-visit.ts",
      "src/flow/runtime/launch/branch-skip.ts",
      "src/flow/runtime/launch/branch-loss.ts",
      "src/flow/runtime/launch/items-limit.ts",
      "src/flow/runtime/launch/join-held-site.ts",
      "src/flow/runtime/compensation/bound-failure.ts",
      "src/app/cancel-cut.ts",
      "src/app/for-undo.ts",
    ],
  };
}
