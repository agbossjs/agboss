// Default Stryker configuration builder for packages/agboss/stryker.config.mjs (kept apart for max-lines).
import { timeoutOf } from "./stryker-timeouts-ms.mjs";

/** Builds the Stryker config object for the selected core shard. */
export function coreStrykerConfig(shards, shardName) {
  const shard = shardName ?? "fencing-leases";
  const chosen = shards[shard];
  if (chosen === undefined)
    throw new Error(`MUTATION_SHARD: "${shard}" is none of ${Object.keys(shards).join(", ")}`);
  return {
    testRunner: "vitest",
    vitest: { configFile: chosen.configFile },
    plugins: ["@stryker-mutator/vitest-runner"],
    mutate: chosen.mutate,
    coverageAnalysis: "perTest",
    concurrency: 3,
    incremental: true,
    // FORCE=1 is `--force`: every mutant runs again, a reused incremental file cannot report a false 100 %
    force: process.env.FORCE === "1",
    incrementalFile: `reports/stryker-incremental-${shard}.json`,
    reporters: ["clear-text", "progress", "json"],
    jsonReporter: { fileName: `reports/mutation/${shard}.json` },
    // #1609: scripts/stryker-equivalents.mjs --report gates survivors (allowing proven equivalents); Stryker itself does not break
    thresholds: { high: 100, low: 95, break: null },
    // #1367: timeoutFactor x the covering tests' net time + timeoutMS is above 3 x the whole run (stryker-timeouts-ms.mjs)
    timeoutMS: timeoutOf(shard),
    timeoutFactor: 3,
    // #1242: the initial run of a shard's tests under coverage, bounded by Stryker at 5 min unless set:
    // the fencing and keys-and-calls dry runs took up to 4 min 46 s on a slow runner and failed there
    // at exactly 5 min (#1207, #1138), with no test hung. 10 min keeps a hang bounded and a slow runner green.
    dryRunTimeoutMinutes: 10,
    tempDirName: `.stryker-tmp-${shard}`,
  };
}
