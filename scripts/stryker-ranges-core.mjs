// The old inline shards of `stryker.config.mjs`, as functions like the newer groups' (#1376): the fence, the outbound call, recovery, undo and the money meter.

export * from "./stryker-ranges-fencing.mjs";
export * from "./stryker-ranges-keys-and-calls.mjs";
export * from "./stryker-ranges-recovery.mjs";
export * from "./stryker-ranges-undo.mjs";
export * from "./stryker-ranges-unwind.mjs";

/**
 * The SQLite fencing stores (#626): epochs, expiry, finish, yield and reclaim in SQL, the lease
 * check in the write's `BEGIN IMMEDIATE`, the scope's mark, the intent's compare-and-set.
 * #1356: split in four shards by file — one shard of all took past 240 min cold (run 46294883581, 1324 mutants);
 * `sqlite-tx`, `sqlite-gate` and `sqlite-calls` are the rest, all four on the one vitest config
 */
export function sqliteStoresShard() {
  return {
    configFile: "vitest.mutation-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-execution-lease.repository.ts",
      "src/infrastructure/sqlite/sqlite-fenced-effect.repository.ts",
      // #1230: the replay of a stored row, its facts and result read as unreadable when of the wrong type
      "src/infrastructure/sqlite/sqlite-fenced-effect-replay.ts",
      // #1317c: the hold of a runOnce's attempt, and the cancel mark's write and the tree's fence checks (#1336)
      "src/infrastructure/sqlite/sqlite-{attempt,operation-rows,tree-fence}.ts",
      // #1621: the scope's mark; the undo mark of an effect and who relies on it
      "src/infrastructure/sqlite/sqlite-{fence-mark,effect-undo,undo-columns}.ts",
    ],
  };
}

/**
 * The `sqlite-tx` shard (#1356): the file's mutex, the hold of a runOnce, the ambient transaction handle (#1317c) and
 * the mark of a served request
 */
export function sqliteTxShard() {
  return {
    configFile: "vitest.mutation-sqlite.config.ts",
    mutate: ["src/infrastructure/sqlite/sqlite-{mutex,hold,transaction,served}.ts"],
  };
}

/**
 * The `sqlite-gate` shard (#1356): the gate and guard of every repository, the open of a file (#1317c) and the
 * cluster's lease mirrored into the database row first (#1321e, D6): the token, the hold, the retire-before-expire,
 * the fail-closed order of the two writes
 */
export function sqliteGateShard() {
  return {
    configFile: "vitest.mutation-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-{gate,guard,open}.ts",
      "src/infrastructure/sqlite/sqlite-cluster-mirror.ts",
      "src/infrastructure/in-memory-cluster-mirror.ts",
      "src/infrastructure/cluster-lease{,-types}.ts",
      // what the cluster composition hands the database as it is: the erasure's rows, an operator's directive (#1529)
      "src/infrastructure/cluster-fence-rows.ts",
      "src/application/id-store-class.ts",
    ],
  };
}

/**
 * The `sqlite-calls` shard (#1356): the lock wait (#1317c), the outbound call's store and its tables (#1317, #825,
 * #1321c: the keys, primary keys and unique indexes that fence and deduplicate) and the claim of a queued child
 * (#1286: a row an instance excludes or an isolated worker owns is never its claim; #1286b: the targeted claim of an
 * isolated worker's child, once, by its id), and the watch that wakes the waiting claimers of other processes (#1555)
 */
export function sqliteCallsShard() {
  return {
    configFile: "vitest.mutation-sqlite.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-lock-wait.ts",
      "src/infrastructure/sqlite/sqlite-outbound-call.repository.ts",
      "src/infrastructure/sqlite/sqlite-outbound-call-{write,pages,schema,settle}.ts",
      "src/infrastructure/sqlite/sqlite-{tables,baseline-schema}.ts",
      "src/infrastructure/sqlite/sqlite-child-execution-queue.repository.ts",
      "src/infrastructure/sqlite/sqlite-child-queue-rows.ts",
      "src/infrastructure/sqlite/sqlite-child-queue-save.ts",
      // #1892: a claim put back by an update alone, never of a gone tree; the open children, page by page
      "src/infrastructure/sqlite/sqlite-child-queue-open.ts",
      "src/infrastructure/sqlite/sqlite-isolated-claim.ts",
      // #1555: the wake-up of the queue's waiting claimers — the file's data_version, read at a period
      "src/infrastructure/sqlite/sqlite-child-queue-watch.ts",
    ],
  };
}

/**
 * Money (#633): the budget meter — every dollar of a tree counted once (#685), in whole
 * micro-dollars (#728) —, the cost ledger, in memory and SQLite, and the checkpoint write that
 * waits for the pass's spend to be in the ledger (#727, #732, #776)
 */
export function moneyShard() {
  return {
    configFile: "vitest.mutation-money.config.ts",
    mutate: [
      "src/budgets/execution-budgets.ts",
      "src/budgets/budget-ledger-queue.ts",
      "src/budgets/reservation-hold.ts",
      "src/budgets/budget-meter-factory.ts",
      "src/budgets/budget-check.ts",
      "src/budgets/budget-reservations.ts",
      "src/budgets/application-spend.ts",
      // #817: a usage record's one ledger state, and a record kept before it read as the same
      "src/finops/ledger-mark.ts",
      "src/infrastructure/cost-ledger.repository.ts",
      "src/infrastructure/sqlite/sqlite-cost-ledger.repository.ts",
      "src/app/settled-spend-checkpointer.ts",
    ],
  };
}
