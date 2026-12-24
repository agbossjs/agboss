import { defineConfig } from "../../../../../src/index.js";
import { seconds } from "../../../../../src/units/index.js";

/** A later profile: the cap of five wins over `weighted`'s three, the balancing stays; the second look comes sooner. */
export default defineConfig({
  queueFairness: { maxConcurrentPerTenant: 5, lookAgainAfter: seconds(2) },
});
