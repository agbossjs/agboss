import { defineConfig } from "../../../../../src/index.js";
import { QueueBalancingStrategy } from "../../../../../src/models/index.js";

/** What a profile that computes its caps gives when it has none: the fields are there, `undefined`. */
const NOT_SET: object = {
  maxConcurrentPerTenant: undefined,
  maxConcurrentPerTenantOnInstance: undefined,
};

/** Its balancing is set; its `undefined` caps say nothing, so a declared cap and an earlier profile's stay. */
export default defineConfig({
  queueFairness: { balancing: QueueBalancingStrategy.TenantLeastInFlight, ...NOT_SET },
});
