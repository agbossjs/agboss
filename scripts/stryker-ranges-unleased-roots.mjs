/**
 * The `unleased-roots` shard (#786): what an autoscaler is told of the work that needs a live worker, so that a pool may rest
 * at zero — the stores' counts, the leases a cluster keeps, the sum of `app.readClusterDemand()`, the two gauges and the
 * query of a KEDA scaler. A source read as 0 is work that sleeps for ever; one that counts what rests is a pool woken in a
 * loop: no mutant lives.
 */
export function unleasedRootsShard() {
  return {
    configFile: "vitest.mutation-unleased-roots.config.ts",
    mutate: [
      "src/application/cluster-demand.ts",
      "src/application/unclaimable-roots.ts",
      "src/deploy/keda-queries.ts",
      "src/infrastructure/in-memory-child-execution-queue.repository.ts",
      "src/infrastructure/in-memory-demand-records.ts",
      "src/infrastructure/in-memory-demand.ts",
      "src/infrastructure/in-memory-due-holds.ts",
      "src/infrastructure/lease-demand-delegates.ts",
      "src/infrastructure/sqlite/sqlite-wake-demand.ts",
      "src/infrastructure/wake-demand.ts",
      "src/infrastructure/wake-demand-waits.ts",
      "src/metrics/cluster-demand-gauges.ts",
    ],
  };
}
