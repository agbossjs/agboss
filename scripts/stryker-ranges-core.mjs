// The old inline shards of `stryker.config.mjs`, as functions like the newer groups' (#1376): the fence, the outbound call, recovery, undo and the money meter.

/**
 * The leases, the holder's fence, the held lease and the store's clock (#533). #1242: split from
 * `fencing-effects` — one shard of both took past its CI limit cold, and each static mutant reruns
 * every test of its shard, so two shards over one test set halve the wall time
 */
export function fencingShard() {
  return {
    configFile: "vitest.mutation.config.ts",
    mutate: [
      "src/infrastructure/{execution-lease.repository,live-lease,clock,reserved-execution-ids}.ts",
      // #1117, #1336: the cancel mark and the stop on the in-memory tree-fence row, written by no lease operation
      "src/infrastructure/in-memory-tree-fence.ts",
      "src/infrastructure/finishing-lease.ts",
      // #1341b: the stop mark and its fence on the SQLite tree-fence row
      "src/infrastructure/sqlite/{sqlite-stop,sqlite-pause}.ts",
      // #1341c: the pause mark and its fence on the in-memory tree-fence row
      "src/infrastructure/in-memory-pause-mark.ts",
      // the undos of a tree on its fence row, in one order with its stop
      "src/infrastructure/{execution-undo,in-memory-undo}.ts",
      "src/infrastructure/sqlite/sqlite-undo.ts",
      // #1458: the framework's hold on both tree-fence rows, its cursor and its reasons
      "src/infrastructure/{in-memory-hold-mark,in-memory-hold-leases,execution-hold}.ts",
      "src/infrastructure/sqlite/{sqlite-framework-hold,sqlite-held-trees,sqlite-hold-leases}.ts",
      "src/app/{held-lease,lease-fence}.ts",
    ],
  };
}

/**
 * The fenced effect, the outbound call's protocol and in-memory store (#533), on the fencing
 * shard's tests (#1242)
 */
export function fencingEffectsShard() {
  return {
    configFile: "vitest.mutation.config.ts",
    mutate: [
      "src/infrastructure/{fenced-effect,in-memory-fenced-effect,outbound-call,in-memory-outbound-call}.repository.ts",
      // the call's changes; #825: the paged listing's keyset, the in-memory record order; #1317: an intent's status
      "src/infrastructure/outbound-call-{changes,pages,status}.ts",
      // #1843: a call settled outside its lease, and its operator anonymised
      "src/infrastructure/in-memory-outbound-call-{settle,rows}.ts",
      // #1317: whether a call's request is stored only masked; the keys of a call (the digest of a business key, the wire key, its prefix)
      "src/app/{outbound-masking,idempotency-keys,outbound-call-keys,idempotency-scope}.ts",
      "src/infrastructure/business-key-digest.ts",
      // #1317c: the buffer a test's in-memory rows write into
      "src/infrastructure/in-memory-effect-writes.ts",
      // #1621: an in-memory store beside other leases is refused
      "src/infrastructure/in-memory-lease-match.ts",
      // #825: a store's static store, read as declared
      "src/infrastructure/store-descriptor.ts",
      // #657, #658 (ambiguity): an error of unknown outcome, the key's age and its retention
      "src/app/outbound-call-{protocol,reconcile,ambiguity,attempt,unknown}.ts",
    ],
  };
}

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
      "src/infrastructure/sqlite/sqlite-{attempt,tree-fence}.ts",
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
 * The business-key identity (fingerprints, conflicts, the key's text rules: #538, #547, #556, #574,
 * #620) and the outbound call's runtime — sends, joins, superseded attempts, endings, reads (#626)
 */
export function keysAndCallsShard() {
  return {
    configFile: "vitest.mutation-calls.config.ts",
    mutate: [
      "src/infrastructure/fenced-effect-key.ts",
      // #1868: how a step's rows are found whatever lease wrote them, and which of several decides
      "src/infrastructure/step-rows.ts",
      // #825: the fingerprint decision and its idempotency keys, the keys the framework made, the
      // key's errors moved out of fenced-effect-key.ts
      "src/infrastructure/fenced-effect-fingerprint.ts",
      "src/infrastructure/idempotency-errors.ts",
      "src/infrastructure/issued-keys.ts",
      // the key text rules every id passes, and the error classes around them
      "src/core/errors.ts",
      "src/core/key-text-rule.ts",
      "src/app/idempotency.ts",
      "src/app/idempotency-work.ts",
      // #795: how far a resend is trusted, and the call's errors
      "src/app/outbound-call-contract.ts",
      "src/app/outbound-call-defaults.ts",
      "src/app/outbound-call-errors.ts",
      // #1317: the recovery and the lookup's verdicts
      "src/app/outbound-recovery.ts",
      "src/app/outbound-call-join.ts",
      "src/app/outbound-call-business.ts",
      "src/app/outbound-call-endings.ts",
      "src/app/outbound-call-cost.ts",
      // #1843: an operator settles a call of unknown outcome, the late answer after it, and the warning before it
      "src/app/{settle-request,settle-outbound-call,settle-price-booking,outbound-call-late}.ts",
      "src/application/pending-call-look.ts",
      "src/infrastructure/outbound-call-record.ts",
      // #1295c: a tool call's id is its idempotency key: unique within the run
      "src/graph/agent-loop/call-ids.ts",
    ],
  };
}

/**
 * Recovery (#633): the sweep, a root taken over, finished work (#520), an end heard once (#562,
 * #596, #597), a tree's moves
 */
export function recoveryShard() {
  return {
    configFile: "vitest.mutation-takeover.config.ts",
    mutate: [
      "src/app/recover-root.ts",
      "src/app/recovery-pass.ts",
      // #1878: how often a tree was taken over without progress, what is no failed attempt of it, and the hold at the limit
      "src/app/takeover-{hold,limit,owed,position,reading,streak,text}.ts",
      "src/app/{undo-takeover,unread-tree}.ts",
      "src/app/unbegun-takeover.ts",
      "src/app/remote/child-takeover.ts",
      "src/app/{store-outages,loop-watch,holder-word,take-report,recent-ids}.ts",
      "src/infrastructure/fenced-work-time.ts",
      "src/app/timed-effect-work.ts",
      // #1187: a paused root beside an untaken answer, woken under its lease
      "src/app/answered-wake.ts",
      // #786: the answer of a withdrawn branch, closed so that no worker is kept for it
      "src/app/left-answers.ts",
      // #1614: an answered tree continued at once by the instance that recorded the answer
      "src/infrastructure/root-wakes.ts",
      "src/infrastructure/wake-queue.ts",
      "src/infrastructure/recoveries-at-work.ts",
      // #1614: and by the workers the store tells of it
      "src/application/answered-watch.ts",
      "src/app/ended-outcome.ts",
      "src/app/ended-tree.ts",
      "src/app/ended-tree-readable.ts",
      "src/app/ended-tree-record.ts",
      "src/app/cancel-request-anew.ts",
      "src/app/tree-ends.ts",
      "src/app/{tree-moves,tree-resume-take,recovery-take,tree-drain,lost-attempt,unstarted-run}.ts",
      // #1614: whether this build may continue a root, asked and written under its lease
      "src/app/{root-admission,answer-admission}.ts",
    ],
  };
}

/**
 * Undo (#633): each undoable action's entry, its undo once and newest first, the marks a
 * takeover reads (#607, #640, #675)
 */
export function undoShard() {
  return {
    configFile: "vitest.mutation-undo.config.ts",
    mutate: [
      "src/flow/runtime/compensation/{undo,undo-action,undo-lease,undo-timeout,held-undo,registry,durable-order,unwinding-marks,unknown-effects,visit-entries,visit-facts,checkpoint-entries,entries-below,step-place,lost-step}.ts",
    ],
  };
}

/**
 * The unwinds (#633): a step's, a child's, a failed join's (#607) and the root's; never on a
 * hand-over (P5), finished by a takeover
 */
export function unwindShard() {
  return {
    configFile: "vitest.mutation-undo.config.ts",
    mutate: [
      "src/flow/runtime/compensation/unwind.ts",
      "src/flow/runtime/compensation/unwind-settle.ts",
      "src/flow/runtime/compensation/child-unwind.ts",
      "src/flow/runtime/compensation/join-unwind.ts",
      // #1281b: a child's undo moved up to its parent, and where it undoes
      "src/flow/runtime/compensation/held-entries.ts",
      // #1860: the steps that launched a child, up to its tree's root; and whether a failure is an undo's
      "src/flow/runtime/compensation/launching-step.ts",
      "src/flow/runtime/failed-undo.ts",
      // #1281 (10): a failed step an `.onError` takes undoes what its children held, before the side path
      "src/flow/runtime/compensation/step-error-undo.ts",
      "src/flow/runtime/{visit-handled,bound-visit}.ts",
      // #1281 (10): a failed join, or a launch stopped at dispatch, does the same
      "src/flow/runtime/compensation/held-on-error.ts",
      "src/flow/runtime/launch/{branch-skip,branch-loss}.ts",
      "src/flow/runtime/launch/items-limit.ts",
      "src/flow/runtime/launch/join-held-site.ts",
      "src/app/compensation/{root-unwind,root-unwind-site,tree-unwind-state,after-undo-look,left-undone}.ts",
      // #1852: held-stop check isolated behind one fail-closed function
      "src/app/held-stop-check.ts",
      // an undo begins on the tree's fence row, whoever holds the tree next ends it, and the failure that began it binds
      "src/app/compensation/begun-parts.ts",
      "src/app/lease-undos.ts",
      "src/flow/runtime/compensation/{begun-undo,bound-failure,failed-at,undo-names,undone-entry,stopped-tree}.ts",
      // #1850: the last look before a finish, and what the lost instance of a root had under way
      "src/app/compensation/{calls-told,finish-check,finish-reversed,root-losses,step-loss}.ts",
      // #1843: a cancel over calls of unknown outcome: what holds the tree, what is left, and the undo of a call carried out after all
      "src/app/compensation/{calls-left,cut-off-steps,owed-undos,recorded-calls,undone-in-full}.ts",
      "src/app/{cancel-cut,for-undo,kept-for-next}.ts",
      "src/flow/runtime/compensation/completed-step.ts",
      "src/app/root-loss-take.ts",
      // #1763: an undo that cannot go on holds its tree, and the entries only this instance knows are kept for the one after
      "src/app/{held-undo,compensation/kept-entries}.ts",
      // #1860: every undo of the tree that failed, whoever ran it, told once
      "src/app/compensation/tree-failures.ts",
      // the undos that ran before the tree's own, as its end counts them
      "src/app/compensation/undos-before-end.ts",
      "src/app/compensation/tree-undo-sites.ts",
      "src/app/tree-unwind.ts",
      "src/app/unwinding-takeover.ts",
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
