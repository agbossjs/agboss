/**
 * #1367: Stryker's limit for one mutant is `timeoutFactor` x the net time of the tests that cover it +
 * `timeoutMS`; a static mutant, or one every test covers, has the net time of the whole shard, and the net
 * time leaves out hooks and setup (the dry run's "overhead"). A mutant no test kills then outlasted the old
 * limit (1.5 x + 20 s), read as a Timeout, and a Timeout counts as killed: a survivor hid in the score
 * (agbossjs/mongodb#103). The dry run is one worker alone, the mutants run three at once, so a mutant's run
 * takes up to 3 x the dry run's: `timeoutFactor` is 3 (`stryker.config.mjs`) and `timeoutMS` here is 3 x the
 * shard's overhead on CI (the dry run's "overhead" in run 44842888444, 2026-11-21), 120 s at least — an async test that hangs
 * is ended by vitest after `testTimeout`, its hooks after `hookTimeout` (20 s each), a chain of up to about 60 s: a limit
 * below that read such a mutant as a Timeout in one run and as Killed in the next — so the limit is 3 x the whole run.
 * A Timeout is then a hang: a loop whose guard the mutant took away, and
 * `scripts/stryker-timeouts.mjs` fails a job on one that is not in `scripts/stryker-proven-hangs.json`.
 * A hang of an async test stays vitest's (`testTimeout`, `hookTimeout` in every `vitest.mutation*.config.ts`:
 * the test fails, the mutant is Killed). A new shard needs its entry: run it, read "Initial test run succeeded.
 * Ran N tests in X seconds (net Y ms, overhead Z ms)" and set 3 x Z, rounded up to 10 s, 120 s at least.
 */
export const TIMEOUTS_MS = {
  fencing: 200_000,
  metrics: 120_000,
  features: 120_000,
  fuzz: 120_000,
  chaos: 120_000,
  "fencing-effects": 240_000,
  "sqlite-stores": 120_000,
  "sqlite-tx": 120_000,
  "sqlite-gate": 120_000,
  "sqlite-calls": 120_000,
  "keys-and-calls": 120_000,
  takeover: 170_000,
  recovery: 180_000,
  undo: 130_000,
  unwind: 200_000,
  "undone-effects": 200_000,
  money: 150_000,
  spend: 220_000,
  cancel: 170_000,
  "fenced-reach": 120_000,
  // 240 s: a mutant of the page cursor makes every paging test loop until vitest ends it (20 s each, 8 covering tests, #1366)
  pauses: 240_000,
  "pauses-sqlite": 120_000,
  "queue-fairness": 120_000,
  "pause-notices": 180_000,
  "pause-poll": 120_000,
  "rate-limits": 120_000,
  "money-runtime": 120_000,
  "cancel-stores": 120_000,
  "mesh-charge": 120_000,
  "a2a-tasks": 120_000,
  "a2a-server": 120_000,
  "a2a-client": 120_000,
  "a2a-direct": 120_000,
  stream: 130_000,
  "store-bound": 120_000,
  "a2a-files": 160_000,
  files: 170_000,
  pii: 120_000,
  trust: 120_000,
  manifest: 120_000,
  anthropic: 120_000,
  "cloud-auth": 120_000,
  "environments-secrets": 120_000,
  "control-plane": 120_000,
  "models-bedrock": 120_000,
  "models-azure": 120_000,
  "model-calls": 120_000,
  resume: 120_000,
  "effect-guard": 120_000,
  "dry-run": 120_000,
  // #1621: the floor; the first run of the shard (deferred to the release) sets it from its overhead
  fork: 120_000,
  "flow-compensation": 120_000,
  "scope-runtime": 120_000,
  dto: 120_000,
  "flow-bounds": 120_000,
  "flow-data": 120_000,
  "flow-shape": 120_000,
  "flow-launch": 120_000,
  "once-state": 120_000,
  "once-child": 120_000,
  "once-mesh": 120_000,
  "fence-checkpoint": 120_000,
  "fence-tree": 120_000,
  "fence-workers": 120_000,
  "fence-config": 120_000,
  "hold-policy": 120_000,
  logging: 120_000,
  tracing: 120_000,
  schedules: 120_000,
  "execution-stream": 120_000,
  experiments: 120_000,
  "cancel-x-runs": 120_000,
  "cancel-x-pauses": 120_000,
  "ledger-run": 120_000,
  "ledger-memory": 120_000,
  "ledger-branch": 120_000,
  "ledger-a2a-client": 120_000,
  "ledger-retention": 120_000,
  "budget-loop": 120_000,
  "budget-flow": 120_000,
  "budget-reply": 120_000,
  "channel-answers": 120_000,
  "assembly-rules": 120_000,
  "assembly-flow": 120_000,
  "assembly-infra": 120_000,
  "assembly-options": 120_000,
  "assembly-option-lists": 120_000,
  "assembly-bounds": 120_000,
  erasure: 120_000,
  holdout: 120_000,
  "storage-compression": 120_000,
  "storage-migrations": 120_000,
  "http-adapter": 120_000,
  "deploy-rules": 120_000,
  replay: 120_000,
  expectations: 120_000,
  // #1529: 3 x the shard's overhead on its first local run, 120 s at least
  steer: 120_000,
  // #1614: the floor; the first run of the shard (deferred to the coordinator) sets it from its overhead
  "root-queue": 120_000,
  // #1664: the floor; the first run of the shard (deferred to the coordinator) sets it from its overhead
  reflection: 120_000,
  // #786: the floor, as above
  "unleased-roots": 120_000,
  shadow: 120_000,
  gemini: 120_000,
  embeddings: 120_000,
  "rag-hybrid": 120_000,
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
  "cli-trust-gate-run": 120_000,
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

/**
 * The `timeoutMS` of `shard`; a shard without an entry fails to load, never runs on a default.
 * @param {string} shard
 * @returns {number}
 */
export function timeoutOf(shard) {
  const ms = TIMEOUTS_MS[shard];
  if (ms === undefined)
    throw new Error(
      `TIMEOUTS_MS (#1367): shard "${shard}" has no entry: set 3 x its dry run's overhead`,
    );
  return ms;
}
