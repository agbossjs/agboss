import { defineConfig } from "../../../../../src/index.js";
import { QueueBalancingStrategy } from "../../../../../src/models/index.js";

/** Weighted claims and a cluster cap of three, over the application's own instance cap. */
export default defineConfig({
  queueFairness: { balancing: QueueBalancingStrategy.TenantWeighted, maxConcurrentPerTenant: 3 },
});
