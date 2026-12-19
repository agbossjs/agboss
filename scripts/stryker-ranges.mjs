/** The Stryker ranges of `packages/agboss/stryker.config.mjs`: a part of a file found by name, not by a fixed line range. */

/** The `files-pii` shard (#1269) of `stryker.config.mjs`: its tests and the files they kill. */
export function filesPiiShard() {
  return {
    configFile: "vitest.mutation-files-pii.config.ts",
    mutate: [
      "src/files/*.ts",
      "src/pii/{key-hierarchy,tokens}.ts",
      // the hashing, the masking and the spend of the policies' model detectors, taken up by a search and carried by a refusal
      "src/pii/{policy-set,policy-hash}.ts",
      // #1301: what a sensitive field of a stored output or start line shows — a token or a mask, never the value
      "src/pii/final-output-mask.ts",
      "src/app/history-finish.ts",
      // #1401: a checkpoint sealed at rest under the piiSecret, and its infrastructure (the rule `pii-secret-rule.ts` is reviewed as not sharded)
      "src/app/sealed-checkpointer.ts",
      "src/application/sealed-infrastructure.ts",
    ],
  };
}

/**
 * The `effect-guard` shard (#1459, ADR-0041) of `stryker.config.mjs`: the guard that refuses a service call a step's
 * statement forbids — the scope stack, the per-port proxy and the facts of a refusal. A cell of the matrix that a
 * mutant changes is an `idempotent` step that repeats a write, or a `read-only` one that writes.
 */
export function effectGuardShard() {
  return {
    configFile: "vitest.mutation-effect-guard.config.ts",
    mutate: [
      "src/app/effect-guard.ts",
      "src/core/error-families/effect-guard-facts.ts",
      // an observer runs outside the step's component and scope (Decision 148)
      "src/core/observer-call.ts",
    ],
  };
}

/**
 * The `dry-run` shard (#1620, ADR-0046) of `stryker.config.mjs`: what a dry run answers instead of a write — the
 * seam list that fails closed, the scope and its report, the Idempotency and step answers, the pause policy, the
 * overlay stores and the synthesized outputs. A mutant that lets a write through is a simulation that charges.
 */
export function dryRunShard() {
  return {
    configFile: "vitest.mutation-dry-run.config.ts",
    mutate: [
      "src/app/dry-run-registry.ts",
      "src/app/simulate-types.ts",
      "src/core/error-families/simulation-errors.ts",
      "src/app/dry-run-scope.ts",
      "src/app/dry-run-seams.ts",
      "src/app/dry-run-service.ts",
      "src/app/dry-run-step.ts",
      "src/app/dry-run-pause.ts",
      "src/app/dry-run-dto.ts",
      "src/app/dry-run-stores.ts",
      "src/app/dry-run-file-stores.ts",
      "src/components/dry-tool.ts",
      "src/flow/runtime/runners/dry-action.ts",
      "src/application/dry-run-execute.ts",
      "src/application/dry-run-host.ts",
    ],
  };
}

/**
 * The `trust` shard (#1466, #1467) of `stryker.config.mjs`: the approval ledger and the signers' registry with
 * their SSHSIG verification, the canonical form and what a signature covers — every protected surface — and the intent changes a change of what is right is signed under (#1449), and the drift classifier that tells a regression from a suspected provider drift (#866). A forged
 * approval or a hash that ignores a part of what the gate decides is a gate turned green: no mutant lives.
 */
export function trustShard() {
  return {
    configFile: "vitest.mutation-trust.config.ts",
    mutate: [
      "src/trust/*.ts",
      "src/eval/surface/*.ts",
      "src/eval/intent/*.ts",
      "src/eval/drift/*.ts",
      "src/internal-trust.ts",
    ],
  };
}

/**
 * The `holdout` shard (#1468, decision 127): the hidden cases in custody — the reference that names a set by its digest, the set and
 * its surface hashes, the signed chain (`agboss.holdout.v1`) and its replay, the monthly budget, the gap and its verdict, the
 * predicate that keeps a laptop and a pull request out, the store, the one run of a suite and the canary sweep. A record that
 * verifies when it should not is a hidden case read by whoever iterates on a node; a budget that does not count is an
 * unlimited query: no mutant lives.
 */
export function holdoutShard() {
  return {
    configFile: "vitest.mutation-holdout.config.ts",
    mutate: ["src/eval/holdout/*.ts", "!src/eval/holdout/index.ts"],
  };
}

/**
 * The `erasure` shard (#1471, ADR-0037): erasure by key — the lease store's job, block and tree state, the claim that
 * refuses a start an erasure blocks, the executors of the data maps (SQLite and in-memory), the tombstones that keep a
 * double-charge key and null its payload, and the engine behind `app.eraseData`, with an actor's anonymisation — its keys,
 * the walkers that find an id in each stored shape, the write guard and the index. A start that slips past a block, a
 * payload that survives its erasure, an id that comes back after its anonymisation or a key that is lost is a person's data kept or a customer charged twice: no mutant lives.
 */
export function erasureShard() {
  return {
    configFile: "vitest.mutation-erasure.config.ts",
    mutate: [
      "src/app/erase-*.ts",
      "src/app/bound-thread.ts",
      "src/application/erase-calls.ts",
      "src/application/operator-calls.ts",
      "src/core/erasure-errors.ts",
      "src/infrastructure/execution-erasure.ts",
      "src/infrastructure/in-memory-erase*.ts",
      "src/infrastructure/in-memory-erasure*.ts",
      "src/infrastructure/in-memory-pause-erase.ts",
      "src/infrastructure/turn-store-erase.ts",
      // a write of a payload-writing store refused once its tree is erased (#1471, decision 25)
      "src/infrastructure/erasure-write.ts",
      "src/infrastructure/sqlite/sqlite-erase*.ts",
      "src/infrastructure/sqlite/sqlite-erasure*.ts",
      "src/run/new-run-id.ts",
      // an actor's anonymisation (#1471, decisions 118 and 122): the keys and the walkers, the write guard, the index
      "src/application/actor-keyring.ts",
      "src/core/actors/*.ts",
      "src/infrastructure/actor-*.ts",
      "src/infrastructure/in-memory-*actors.ts",
      "src/infrastructure/turn-store-actors.ts",
      "src/infrastructure/sqlite/sqlite-actor-*.ts",
      "src/infrastructure/sqlite/sqlite-pause-notice-actors.ts",
      // the write-ahead log checkpoint before an erasure completes (#1471 AC7)
      "src/infrastructure/sqlite/sqlite-scrub.ts",
    ],
  };
}

/**
 * The `manifest` shard (#1461, ADR-0042): the build manifest and what start does with it — the format, the hashes, the
 * file inventory, the attestation, every fail-closed branch of the start check, the override and the composite-profile
 * rule — and the guard of a served model snapshot. An instance that starts on a build that is not the attested one
 * is a gate turned green after the fact: no mutant lives.
 */
export function manifestShard() {
  return {
    configFile: "vitest.mutation-manifest.config.ts",
    mutate: [
      "src/manifest/*.ts",
      "src/run/snapshot-guard.ts",
      "src/application/instance-build.ts",
      "src/internal-manifest.ts",
    ],
  };
}

/**
 * The `resume` shard (#1465, ADR-0043): the relation between two snapshots — every channel, the walk of the new
 * graph from a resting point — the build store (rank, liveness, the identity an execution is stamped with), the
 * decision of who may continue an execution (the rank that never goes down, the relation, the project's policy), the
 * look that holds what no live build can continue (and the scale-to-zero rule that leaves what is asleep), the deployment
 * options it reads, the allowlist a build claims queued children by, and the lift that asks the rank. A resume the relation lets through
 * wrongly continues an execution on state it cannot read: no mutant lives.
 */
export function resumeShard() {
  return {
    configFile: "vitest.mutation-resume.config.ts",
    mutate: [
      "src/resume/resume-{contracts,flow,flow-facts,other-checks,problems,read,relation,scope-checks,site,snapshot}.ts",
      "src/resume/child-entries.ts",
      "src/app/{own-build,resume-gate,resting-point}.ts",
      "src/app/remote/child-eligibility.ts",
      "src/infrastructure/child-claim.ts",
      "src/application/{build-look,build-calls,build-scale-to-zero,deployment}.ts",
      "src/turns/builds{,-executions,-forget,-rows}.ts",
      "src/infrastructure/sqlite/sqlite-served-builds.ts",
    ],
  };
}

/**
 * The `pause-poll` shard (#1492, decision 72): a channel's poll of a pause it sent — the claim under a token, what each
 * outcome writes (the next schedule, the failure with its backoff, the claim given back, the hold of a checkpoint no key
 * opens, the answer), the look of the pause timers, the pace a channel is polled at, the assembly rules, the compare-and-set
 * transitions every store reads and the guard that keeps a build from polling what it cannot continue. A poll that
 * claims twice, a write under a lost claim or an answer recorded beside a webhook's is a step run twice: no mutant lives.
 */
export function pausePollShard() {
  return {
    configFile: "vitest.mutation-pause-poll.config.ts",
    mutate: [
      // #1520: the actor and the reply a poll found — checked, refused, written — and whose answer asks permitAnswer
      "src/app/{pause-poll,pause-poll-parts,pause-poll-answer,poll-actor,poll-gate,workflow-poll}.ts",
      "src/application/pause-poll-look.ts",
      "src/flow/runtime/pause-first-poll.ts",
      "src/channels/{channel-polling,channel-poll-rules}.ts",
      "src/infrastructure/{pause-poll-state,pause-poll-transitions}.ts",
    ],
  };
}

/**
 * The `spend` shard (#1356) of `stryker.config.mjs`: what a call or a service cost and which usage counts — the
 * usage record and its multiset key (counted once), the cost of a call and of a service, the usage a checkpoint
 * restores and a response reports, the spend of a queued child, the budget's rules, periods and deadline, and
 * the run's budgets.
 */
export function spendShard() {
  return {
    configFile: "vitest.mutation-spend.config.ts",
    mutate: [
      "src/finops/{record-stream,usage,cost-report,cost-source,cost-category,fallback-mark,served-by,one-hour-writes}.ts",
      "src/app/restored-usage.ts",
      "src/app/remote/queued-child-spend.ts",
      "src/models/calls/response-usage.ts",
      "src/models/cost.ts",
      "src/components/{spend-recorder,decision-model}.ts",
      "src/application/budget-profile.ts",
      "src/budgets/{budget,budget-overlay,budget-period,budget-rules,budget-spend,execution-deadline}.ts",
      "src/run/run-budgets.ts",
    ],
  };
}

/**
 * The `cancel` shard (#1356) of `stryker.config.mjs`: the cancel of a thread and of a resting tree (its durable
 * mark, a paused tree's undo and end, the sweep of a request that died half way, a request on another instance)
 * and what a lease reports and releases when it is lost, released or taken over.
 */
export function cancelShard() {
  return {
    configFile: "vitest.mutation-cancel.config.ts",
    mutate: [
      "src/app/cancel-{marks,paused,remote,requests,resting,thread,watch}.ts",
      // #1341b: a stop is a cancel that undoes nothing — its requests, thread call and lease marks
      "src/app/{interrupt-controls,interrupt-requests,stop-requests,stop-thread,lease-marks,request-checks,external-pause,take-end}.ts",
      "src/app/{lease-lost,lease-stopped,lease-releases,lease-reporting}.ts",
      // #1325b: a write refused after its tree's cancel, and the one test of what ends a tree as cancelled
      "src/app/cancel-fenced.ts",
      "src/core/execution-cancelled.ts",
      // #1341c: an operator's pause and its lift — the command, the park, the unpause, the pause mark's reads
      "src/app/{pause-thread,unpause-thread,unpause-move,parked-output,paused-tree}.ts",
      // #1694: whether a holder's own token is under its tree's pause or hold fence, and the end it defers to its rest
      "src/app/{fenced-holder,deferred-end,deferred-rest}.ts",
      // #1624: who an interrupt is for and who asked — the owner, or an audited operator that may reach any owner's thread
      "src/app/operator-caller.ts",
    ],
  };
}

/**
 * The `fenced-reach` shard (#1356) of `stryker.config.mjs`: the fenced effects a component injects (#890), the
 * execution's fence a step reads and the components that reach a fencing service.
 */
export function fencedReachShard() {
  return {
    configFile: "vitest.mutation-fenced-reach.config.ts",
    mutate: [
      "src/app/idempotency.ts",
      "src/flow/context/execution-fence.ts",
      "src/components/container/fenced-reach.ts",
      // the effect an A2A skill's nodes reach through their deps: a direct-reply skill must reach none (#1319)
      "src/a2a/a2a-effect-reach.ts",
    ],
  };
}

/**
 * The `pauses` shard (#1356) of `stryker.config.mjs`: the built-in in-memory pause store (#265, #267, #941, #946,
 * #1099): its transitions and their closers, the mailboxes of notices and their order, the scans, the
 * reassignment and the record's kind.
 */
export function pausesShard() {
  return {
    configFile: "vitest.mutation-pauses.config.ts",
    mutate: [
      "src/infrastructure/{instants,pause-copies,pause-instants-valid,pause-key,pause-answer-instants,paused-run-instants,pause-answer-log,pause-bound,pause-closers,pause-closing,pause-log-repair,pause-mailboxes,pause-notice-plans,pause-limits-stored,pause-notices,pause-reassign-transition,pause-record,pause-replacement,pause-scans,pause-seen,pause-timeout-change,pause-transitions}.ts",
      "src/infrastructure/in-memory-pause-{book,queries,store,lookup,polls}.ts",
      // #1458: the time a hold took is not counted: each open pause moves once per hold epoch, clamped to the run's deadline
      "src/infrastructure/pause-hold-shift.ts",
      "src/infrastructure/in-memory-step.ts",
      // #1307: a refused decision at once marks the pause sent, so its listeners and channel are told
      "src/flow/runtime/pause-asked.ts",
      // #1307c: an answer is recorded only once its target's permitAnswer said true; fails closed
      "src/app/{answer-permit,answer-parts,answer-write,pause-expiry-reassign}.ts",
      // #1307, Q-D: where the limits are first written (the opening's deadline, cap and counts), read back (the expiry's context) and fail closed (the strict stored record)
      "src/flow/runtime/pause-record-made.ts:182-270",
      "src/flow/runtime/pause-open.ts",
      "src/app/pause-expiry.ts:121-138",
      "src/infrastructure/stored-pause.ts",
      // #1307, #1310: the limits and the permission of a reassignment and a timeout change — the chain's counts and total wait, the destination, the deadline a change sets, the request's checks
      "src/app/{timeout-request,pause-timeout,pause-limits,pause-reassign-deadline,pause-reassign-names,pause-reassign-plan,pause-reassign-support}.ts",
    ],
  };
}

/**
 * The `pauses-sqlite` shard (#1356) of `stryker.config.mjs`: the built-in SQLite pause store: its schema and
 * migrations, the row statements of each transition, the notices' rows, the scans and the reassignment.
 */
export function pausesSqliteShard() {
  return {
    configFile: "vitest.mutation-pauses-sqlite.config.ts",
    mutate: ["src/infrastructure/sqlite/sqlite-pause-*.ts"],
  };
}

/**
 * The `pause-notices` shard (#1356) of `stryker.config.mjs`: the delivery of a pause's notices to its channel
 * (#940): the claim and its renewal, the retry and the set-aside, the receiving side and the call.
 */
export function pauseNoticesShard() {
  return {
    configFile: "vitest.mutation-pause-notices.config.ts",
    mutate: ["src/app/pause-notice-*.ts", "src/app/pause-timeout-events.ts"],
  };
}

/**
 * The `rate-limits` shard (#1356) of `stryker.config.mjs`: the built-in rate limit stores — the slots a
 * provider's calls hold across instances, the windows and the pauses after a 429 — and the policy they apply.
 */
export function rateLimitsShard() {
  return {
    configFile: "vitest.mutation-rate-limits.config.ts",
    mutate: [
      "src/infrastructure/rate-limit.repository.ts",
      "src/infrastructure/sqlite/sqlite-rate-limit.repository.ts",
      "src/models/policies/rate-limit-policy.ts",
    ],
  };
}

export * from "./stryker-ranges-money.mjs";
export * from "./stryker-ranges-steer.mjs";
export * from "./stryker-ranges-once.mjs";
export * from "./stryker-ranges-fence.mjs";
export * from "./stryker-ranges-ledger.mjs";
export * from "./stryker-ranges-budget.mjs";
export * from "./stryker-ranges-whole.mjs";
export * from "./stryker-ranges-files.mjs";
