import { defineConfig } from "../../../../../src/index.js";

/** A later profile: the cap of five wins over `weighted`'s three, the balancing stays. */
export default defineConfig({
  queueFairness: { maxConcurrentPerTenant: 5, lookAgainAfter: 2_000 },
});
