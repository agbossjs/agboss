// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `fencing-leases` shard (split from `fencing`). */
export function fencingLeasesShard() {
  return {
    configFile: "vitest.mutation-fencing-leases.config.ts",
    mutate: [
      "src/infrastructure/execution-lease.repository.ts",
      "src/infrastructure/live-lease.ts",
      "src/infrastructure/clock.ts",
      "src/infrastructure/reserved-execution-ids.ts",
      "src/infrastructure/finishing-lease.ts",
      "src/app/held-lease.ts",
      "src/app/lease-fence.ts",
    ],
  };
}

/** The `fencing-memory-fence` shard (split from `fencing`). */
export function fencingMemoryFenceShard() {
  return {
    configFile: "vitest.mutation-fencing-memory-fence.config.ts",
    mutate: [
      "src/infrastructure/in-memory-tree-fence.ts",
      "src/infrastructure/in-memory-pause-mark.ts",
      "src/infrastructure/execution-undo.ts",
      "src/infrastructure/in-memory-undo.ts",
    ],
  };
}

/** The `fencing-memory-hold` shard (split from `fencing`). */
export function fencingMemoryHoldShard() {
  return {
    configFile: "vitest.mutation-fencing-memory-hold.config.ts",
    mutate: [
      "src/infrastructure/in-memory-hold-mark.ts",
      "src/infrastructure/in-memory-hold-leases.ts",
      "src/infrastructure/execution-hold.ts",
    ],
  };
}

/** The `fencing-sqlite` shard (split from `fencing`). */
export function fencingSqliteShard() {
  return {
    configFile: "vitest.mutation-fencing-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-stop.ts",
      "src/infrastructure/sqlite/sqlite-pause.ts",
      "src/infrastructure/sqlite/sqlite-undo.ts",
      "src/infrastructure/sqlite/sqlite-framework-hold.ts",
      "src/infrastructure/sqlite/sqlite-held-trees.ts",
      "src/infrastructure/sqlite/sqlite-hold-leases.ts",
    ],
  };
}

/** The `fencing-effects-stores` shard (split from `fencing-effects`). */
export function fencingEffectsStoresShard() {
  return {
    configFile: "vitest.mutation-fencing-effects-stores.config.ts",
    mutate: [
      "src/infrastructure/fenced-effect.repository.ts",
      "src/infrastructure/in-memory-fenced-effect.repository.ts",
      "src/infrastructure/outbound-call.repository.ts",
      "src/infrastructure/in-memory-outbound-call.repository.ts",
      "src/infrastructure/in-memory-effect-writes.ts",
      "src/infrastructure/in-memory-lease-match.ts",
      "src/infrastructure/store-descriptor.ts",
    ],
  };
}

/** The `fencing-effects-calls` shard (split from `fencing-effects`). */
export function fencingEffectsCallsShard() {
  return {
    configFile: "vitest.mutation-fencing-effects-calls.config.ts",
    mutate: [
      "src/infrastructure/outbound-call-changes.ts",
      "src/infrastructure/outbound-call-pages.ts",
      "src/infrastructure/outbound-call-status.ts",
      "src/infrastructure/in-memory-outbound-call-settle.ts",
      "src/infrastructure/in-memory-outbound-call-rows.ts",
      "src/app/outbound-masking.ts",
      "src/app/idempotency-keys.ts",
      "src/app/outbound-call-keys.ts",
      "src/app/idempotency-scope.ts",
      "src/infrastructure/business-key-digest.ts",
    ],
  };
}

/** The `fencing-effects-protocol` shard (split from `fencing-effects`). */
export function fencingEffectsProtocolShard() {
  return {
    configFile: "vitest.mutation-fencing-effects-protocol.config.ts",
    mutate: [
      "src/app/outbound-call-protocol.ts",
      "src/app/outbound-call-reconcile.ts",
      "src/app/outbound-call-ambiguity.ts",
      "src/app/outbound-call-attempt.ts",
      "src/app/outbound-call-unknown.ts",
    ],
  };
}
