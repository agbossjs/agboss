// Timeout entries for the CLI's shards (split from stryker-timeouts-ms.mjs for max-lines).
export const CLI_TIMEOUTS_MS = {
  // the CLI's shards (packages/agboss-cli/stryker-shards.mjs), named `cli-<shard>` (#1048, #1485, #1467)
  "cli-stream": 120_000,
  "cli-executions-watch": 120_000,
  // #1621: the floor; the first run of the shard sets it from its overhead
  "cli-executions-fork": 120_000,
  "cli-observability": 120_000,
  "cli-supply-chain": 120_000,
  "cli-source-digest": 120_000,
  "cli-trust-baseline": 120_000,
  "cli-trust-policy": 120_000,
  "cli-trust-approvals": 120_000,
  "cli-trust-gate-run-checks": 120_000,
  "cli-trust-gate-run-stages": 120_000,
  "cli-trust-gate-run-holdout": 120_000,
  "cli-eval-matrix": 120_000,
  "cli-expectations": 120_000,
  "cli-eval-shadow": 120_000,
  "cli-eval-gates": 120_000,
  "cli-eval-triage": 120_000,
  "cli-operator": 120_000,
  "cli-day2": 120_000,
  "cli-deploy": 120_000,
  "cli-source-digest-grammar": 120_000,
  "cli-source-digest-closure": 120_000,
  "cli-raw-console": 120_000,
  "cli-features": 120_000,
};
