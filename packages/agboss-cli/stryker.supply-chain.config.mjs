/**
 * Mutation testing of the supply-chain verification (#1485): what decides that an `@agboss/*` package is the
 * framework's own build — the lockfile readers, the claims a statement must make, the Sigstore glue, the stage and
 * its signed exceptions. A claim that is not checked is a compromised package that passes the gate: no mutant lives.
 * Run: `npx stryker run stryker.supply-chain.config.mjs` in this package (under a gate slot).
 */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.mutation-supply-chain.config.ts" },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/supply-chain/{claims,framework-provenance,lockfile,lockfile-types,npm-lock,pnpm-lock,yarn-lock,sigstore-verify,stage,verify-package}.ts",
  ],
  coverageAnalysis: "perTest",
  concurrency: 2,
  incremental: true,
  incrementalFile: "reports/stryker-incremental-cli-supply-chain.json",
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/cli-supply-chain.json" },
  thresholds: { high: 100, low: 95, break: 100 },
  timeoutMS: 30000,
  tempDirName: ".stryker-tmp-cli-supply-chain",
};
