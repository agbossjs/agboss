import { defineConfig } from "../../../../../src/index.js";

/** A cap no worker can run with: the assembly refuses it by its rule, whichever profile it came from. */
export default defineConfig({ queueFairness: { maxConcurrentPerTenant: 0 } });
