/**
 * The `queue-fairness` shard (#1616): how the workers of a cluster share the durable queues between tenants — the options
 * and their rule, the claim order of the three strategies, the virtual time of a tenant and the cap on what one tenant runs
 * at once. A cap that lets a tenant run one more than it may, a tenant that is served twice for one turn or a tenant that
 * returns from idleness with credit is a guarantee broken: no mutant lives.
 */
export function queueFairnessShard() {
  return {
    configFile: "vitest.mutation-queue-fairness.config.ts",
    mutate: [
      "src/application/queue-fairness.ts",
      "src/infrastructure/tenant-fairness.ts",
      "src/infrastructure/lease-place.ts",
      "src/infrastructure/in-memory-tenant-queue.ts",
      "src/infrastructure/in-memory-queue-levels.ts",
      "src/infrastructure/in-memory-waiting-rows.ts",
      "src/infrastructure/in-memory-root-queue-claims.ts",
      "src/infrastructure/in-memory-child-queue-ops.ts",
      // #1897: the refusal of a withdrawal by a parent that lost its lease
      "src/infrastructure/child-withdrawal.ts",
      "src/infrastructure/sqlite/sqlite-tenant-queue-state.ts",
      "src/infrastructure/sqlite/sqlite-active-tenants.ts",
      "src/app/remote/queue-fairness-wiring.ts",
      "src/app/remote/children-wait.ts",
      "src/app/remote/cross-backend-fairness.ts",
      "src/app/waiting-mark.ts",
      "src/infrastructure/sqlite/sqlite-fair-claim.ts",
      "src/infrastructure/sqlite/sqlite-fair-isolated.ts",
      "src/infrastructure/sqlite/sqlite-isolated-claim.ts",
      "src/infrastructure/sqlite/sqlite-waiting-tenants.ts",
      "src/infrastructure/sqlite/sqlite-waiting-mark.ts",
      "src/infrastructure/sqlite/sqlite-child-queue-claim.ts",
      "src/infrastructure/sqlite/sqlite-root-queue-claim.ts",
    ],
  };
}
