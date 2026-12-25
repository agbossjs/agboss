// The shards of #1366 (fence, lease and cancel) whose rules are declarations of files with other code (split from stryker-ranges.mjs for max-lines, re-exported by it).

/** The `takeover` shard of `stryker.config.mjs`, moved here to keep that file under its line limit (#1366). */
export function takeoverShard() {
  return {
    configFile: "vitest.mutation-takeover.config.ts",
    mutate: [
      "src/app/lease-yields.ts",
      "src/app/execution-leases.ts",
      "src/app/audit-log-writer.ts",
      "src/app/head-checkpoint.ts",
      "src/app/handed-over.ts",
      // #1614: the hand-over and fenced-refusal guards, a leaf the interrupt cleanups import without a cycle
      "src/app/handed-over-error.ts",
      // #1325a: a hand-over is no failure (its kinds, codes and the record guard) and the families' classes
      "src/core/error-families/hand-over.ts",
      "src/core/error-families/family.ts",
      "src/core/error-families/family-args.ts",
      // a paid family error's spend, read through the report finops/cost-report sets
      "src/core/error-families/spend-report.ts",
    ],
  };
}

/**
 * The `fence-checkpoint` shard (#1366, #1165): the checkpoint a holder writes only after it renewed its lease,
 * the checkpoint that is the latest of its thread after a clock step back, the leg that is announced only
 * while its lease is still held, the checkpoint sealed at rest (#1401) and the hold of a tree the framework
 * cannot continue (#1458).
 */
export function fenceCheckpointShard() {
  return {
    configFile: "vitest.mutation-fence-checkpoint.config.ts",
    mutate: [
      "src/app/leased-checkpointer.ts",
      "src/app/observed-pass.ts",
      // #1852: shared pass wait, late-write flushing/classification, lease retake above pause fence
      "src/app/observed-pass-wait.ts",
      "src/app/lease-retake.ts",
      "src/app/lease-renew-ops.ts",
      "src/app/lease-yield-ops.ts",
      "src/app/remote/queued-child-context.ts",
      "src/langchain-adapter/late-writes.ts",
      "src/run/{pass-wait,pass-wait-config,pass-wait-helpers,late-write-flush,late-write-errors}.ts",
      // #1401: the checkpoint sealed under the application's PII secret, and the saver wrapped only when it is named
      "src/app/sealed-checkpointer.ts",
      "src/application/sealed-infrastructure.ts",
      // #1458: the framework's hold of a tree that cannot be continued, and what raises it (a step that must not run)
      "src/app/{framework-hold,planned-or-held,restored-check,checkpoint-readable,hold-reason}.ts",
      "src/flow/runtime/{hold-errors,restored-values}.ts",
      // #1763: the error of a sealed value no key opens, and the hold a step keeps whoever catches it
      "src/core/unseal-error.ts",
      "src/flow/context/{frame-hold,step-hold}.ts",
      // #1843: a step that ends with calls of unknown outcome
      "src/flow/runtime/{unknown-calls,compensation/unknown-effects-text}.ts",
      // #1458: the lift of a hold, crash-safe (lift_at latched, each pause shifted once per epoch, then cleared), and the bulk cancel
      "src/app/{hold-commands,hold-changes,held-effects,hold-of-calls,on-lift,calls-asked}.ts",
    ],
  };
}

/**
 * The `fence-tree` shard (#1366, #1065): the end of a tree whose instance died, taken under the tree's lease,
 * the pause deadline's drain and move, and a child's failure announced by the pass that holds the tree.
 */
export function fenceTreeShard() {
  return {
    configFile: "vitest.mutation-fence-tree.config.ts",
    mutate: [
      "src/app/orphan-tree.ts",
      "src/app/tree-expiry.ts",
      // #1065: the drain's passes (answers marked taken, the rest a cancel or a stop met, a hold raised) and the timer look that expires due pauses
      "src/app/drain-passes.ts",
      "src/application/pause-expiry-look.ts",
      "src/flow/runtime/child-failure.ts",
      // #1341c: a child met by its tree's pause is parked, not ended; the pause of a branch as LangGraph's drain
      "src/flow/runtime/child-parked.ts",
      "src/flow/runtime/drained.ts",
    ],
  };
}

/**
 * The `fence-workers` shard (#1366): the claims of the queued children's workers under a lease each, and the
 * lease and slots a step runs under.
 */
export function fenceWorkersShard() {
  return {
    configFile: "vitest.mutation-fence-workers.config.ts",
    mutate: [
      "src/app/remote/child-workers.ts",
      "src/app/remote/queue-reads.ts",
      // how many children an instance may claim: one that only waits for its own is not counted
      "src/app/remote/child-room.ts",
      // which process of an isolated child may work: never more than the instance has step slots
      "src/app/remote/fork-slot.ts",
      "src/app/remote/fork-permit.ts",
      // which processes of isolated children are ended: never one that works
      "src/app/remote/fork-watch.ts",
      "src/app/remote/claimed-child-run.ts",
      "src/app/remote/pre-held.ts",
      // #1859: the marks a child's worker and its waiting parent read, and the pace of its reclaims
      "src/app/remote/{tree-refusal,reclaim-pacing,waiting-parent}.ts",
      "src/flow/runtime/{step-frame,step-under-lease}.ts",
    ],
  };
}

/**
 * The `fence-config` shard (#1366): the assembly's pairing of a fencing store with the lease store, and a
 * retention that stays above the lease.
 */
export function fenceConfigShard() {
  return {
    configFile: "vitest.mutation-fence-config.config.ts",
    mutate: [
      "src/application/implementations.ts",
      "src/application/in-memory-stores.ts",
      "src/application/retention.ts",
    ],
  };
}

/**
 * The `cancel-x-runs` shard (#1366): the runs in flight a cancel aborts, by thread and by tree, a branch that
 * ends cancelled or passes a stop through, and the wait for a remote task that is cancelled at its deadline.
 */
export function cancelRunsShard() {
  return {
    configFile: "vitest.mutation-cancel-x-runs.config.ts",
    mutate: [
      "src/app/live-runs.ts",
      "src/app/live-run-index.ts",
      "src/app/cancelled-run.ts",
      "src/a2a/client/a2a-waiter.ts",
      "src/flow/runtime/launch/branch-end.ts",
    ],
  };
}

/**
 * The `cancel-x-pauses` shard (#1366): a tree's end that closes its pauses (cancelled or not taken), the
 * expiry that a cancel beats, the pauses a launch withdraws and the pause step's answer.
 */
export function cancelPausesShard() {
  return {
    configFile: "vitest.mutation-cancel-x-pauses.config.ts",
    mutate: [
      "src/app/pause-expiry.ts",
      "src/app/tree-end-pauses.ts",
      "src/flow/runtime/launch/withdrawn-pauses.ts",
      "src/flow/runtime/pause.ts",
      "src/flow/runtime/pause-send.ts",
      "src/flow/runtime/pause-open.ts",
    ],
  };
}

/**
 * The `hold-policy` shard (#1552): what the framework does on its own about a held tree — the policy and its defaults,
 * the strict proof before an automatic lift, the one notice per hold and stage across the cluster, the look that lifts,
 * cancels on an opt-in ttl (fail closed on a blocked undo) and escalates, and the assembly rules of `holdPolicy`;
 * #1571: the ask for a missing required input.
 */
export function holdPolicyShard() {
  return {
    configFile: "vitest.mutation-hold-policy.config.ts",
    mutate: [
      "src/application/{hold-policy,hold-policy-ask,hold-action-plan,hold-auto-lift,hold-notices,hold-policy-look,hold-policy-actions,hold-calls-settled,hold-calls-asked,hold-calls-pending,settled-notices}.ts",
      "src/flow/analyse/rules/hold-policy{,-ask}-rules.ts",
      // #1571: the ask for a missing required input — its pauses, its answer's shape, its fallback to a hold
      "src/flow/runtime/missing-input-{pause,answer,visit,epoch}.ts",
      // its resolved form as `agboss describe` tells it
      "src/describe/hold-ask.ts",
    ],
  };
}
