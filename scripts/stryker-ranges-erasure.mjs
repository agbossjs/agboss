// Split mutation shard definitions (under 200 code lines for eslint max-lines).

/** The `erasure-engine` shard (split from `erasure`). */
export function erasureEngineShard() {
  return {
    configFile: "vitest.mutation-erasure-engine.config.ts",
    mutate: [
      "src/app/erase-scope.ts",
      "src/app/erase-forks.ts",
      "src/app/erase-report.ts",
      "src/app/erase-data.ts",
      "src/app/erase-drain.ts",
      "src/app/erase-json.ts",
      "src/app/erase-types.ts",
      "src/app/bound-thread.ts",
      "src/application/erase-calls.ts",
      "src/application/operator-calls.ts",
      "src/core/erasure-errors.ts",
      "src/run/new-run-id.ts",
    ],
  };
}

/** The `erasure-run` shard (split from `erasure`). */
export function erasureRunShard() {
  return {
    configFile: "vitest.mutation-erasure-run.config.ts",
    mutate: [
      "src/app/erase-run.ts",
      "src/app/erase-jobs.ts",
      "src/app/erase-run-settle.ts",
      "src/app/erase-options.ts",
      "src/app/erase-scrub.ts",
      "src/app/erase-phases.ts",
      "src/app/erase-surface.ts",
      "src/app/erase-rags.ts",
      "src/app/erase-holders.ts",
      "src/app/erase-waiting.ts",
      "src/app/erase-runner-lease.ts",
      "src/app/erase-system-actor.ts",
    ],
  };
}

/** The `erasure-actors-app` shard (split from `erasure`). */
export function erasureActorsAppShard() {
  return {
    configFile: "vitest.mutation-erasure-actors-app.config.ts",
    mutate: [
      "src/app/erase-actor.ts",
      "src/app/erase-actor-pauses.ts",
      "src/app/erase-actor-run.ts",
      "src/app/erase-actor-report.ts",
      "src/application/actor-keyring.ts",
      "src/core/actors/actor-references.ts",
      "src/core/actors/actor-shapes.ts",
      "src/core/actors/actor-tables.ts",
      "src/core/actors/actor-guard.ts",
    ],
  };
}

/** The `erasure-memory-core` shard (split from `erasure`). */
export function erasureMemoryCoreShard() {
  return {
    configFile: "vitest.mutation-erasure-memory-core.config.ts",
    mutate: [
      "src/infrastructure/in-memory-erasure-reach.ts",
      "src/infrastructure/in-memory-erasure.ts",
      "src/infrastructure/in-memory-erase.ts",
    ],
  };
}

/** The `erasure-memory-stores` shard (split from `erasure`). */
export function erasureMemoryStoresShard() {
  return {
    configFile: "vitest.mutation-erasure-memory-stores.config.ts",
    mutate: [
      "src/infrastructure/in-memory-erasure-leases.ts",
      "src/infrastructure/in-memory-erasure-late.ts",
      "src/infrastructure/in-memory-erasure-source.ts",
      "src/infrastructure/in-memory-erase-marked.ts",
      "src/infrastructure/in-memory-erase-root-queue.ts",
      "src/infrastructure/in-memory-erase-effects.ts",
      "src/infrastructure/in-memory-erase-reflection.ts",
      "src/infrastructure/in-memory-erase-child-queue.ts",
      "src/infrastructure/in-memory-fork-claims.ts",
      "src/infrastructure/in-memory-start-blocks.ts",
      "src/infrastructure/in-memory-pause-erase.ts",
      "src/infrastructure/execution-erasure.ts",
      "src/infrastructure/erasure-finished.ts",
      "src/infrastructure/erasure-write.ts",
    ],
  };
}

/** The `erasure-sqlite-core` shard (split from `erasure`). */
export function erasureSqliteCoreShard() {
  return {
    configFile: "vitest.mutation-erasure-sqlite-core.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-erase-select.ts",
      "src/infrastructure/sqlite/sqlite-erasure.ts",
      "src/infrastructure/sqlite/sqlite-erase-by-map.ts",
      "src/infrastructure/sqlite/sqlite-rewrite.ts",
    ],
  };
}

/** The `erasure-sqlite-stores` shard (split from `erasure`). */
export function erasureSqliteStoresShard() {
  return {
    configFile: "vitest.mutation-erasure-sqlite-stores.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-erasure-trees.ts",
      "src/infrastructure/sqlite/sqlite-erasure-claim.ts",
      "src/infrastructure/sqlite/sqlite-erase-actions.ts",
      "src/infrastructure/sqlite/sqlite-fork-claims.ts",
      "src/infrastructure/sqlite/sqlite-erasure-leases.ts",
      "src/infrastructure/sqlite/sqlite-erase-marked.ts",
      "src/infrastructure/sqlite/sqlite-erasure-late.ts",
      "src/infrastructure/sqlite/sqlite-erasure-source.ts",
      "src/infrastructure/sqlite/sqlite-scrub.ts",
      "src/infrastructure/turn-store-erase.ts",
    ],
  };
}

/** The `erasure-actors-stores` shard (split from `erasure`). */
export function erasureActorsStoresShard() {
  return {
    configFile: "vitest.mutation-erasure-actors-stores.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-actor-anonymise.ts",
      "src/core/actors/sqlite-actors.ts",
      "src/infrastructure/sqlite/sqlite-pause-notice-actors.ts",
      "src/infrastructure/sqlite/sqlite-erasure-actors.ts",
      "src/infrastructure/sqlite/sqlite-actor-stores.ts",
      "src/infrastructure/in-memory-pause-actors.ts",
      "src/infrastructure/in-memory-actors.ts",
      "src/infrastructure/in-memory-history-actors.ts",
      "src/infrastructure/turn-store-actors.ts",
      "src/infrastructure/actor-keys.ts",
      "src/infrastructure/actor-data-map.ts",
      "src/infrastructure/actor-pause.ts",
      "src/infrastructure/actor-turn-records.ts",
    ],
  };
}
