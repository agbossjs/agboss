/** The Stryker ranges of `packages/agboss/stryker.config.mjs`: a part of a file found by name, not by a fixed line range. */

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
      "src/app/component-scope.ts",
      "src/core/error-families/effect-guard-facts.ts",
      // an observer runs outside the step's component and scope (Decision 148)
      "src/core/observer-call.ts",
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
      "src/eval/judge-model.ts",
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
 * options it reads, the allowlist a build claims queued children by, and the lift that asks the rank — and where a resume asks:
 * before its answer is recorded and under the lease (#1925). A resume the relation lets through
 * wrongly continues an execution on state it cannot read: no mutant lives.
 */
export function resumeShard() {
  return {
    configFile: "vitest.mutation-resume.config.ts",
    mutate: [
      "src/resume/resume-{contracts,flow,flow-facts,other-checks,problems,read,relation,scope-checks,site,snapshot}.ts",
      "src/{resume/child-entries,core/order}.ts",
      "src/app/{own-build,own-build-stamp,build-deps,resume-gate,resting-point,resting-run,root-build-gate,gated-moves}.ts",
      "src/run/build-stamp.ts",
      // #1614: whether a recorded answer fits this build's form
      "src/{app,channels}/answer-fit.ts",
      "src/app/{kept-answers,left-answer-warnings,remote/handed-down-answers}.ts",
      "src/app/remote/child-eligibility.ts",
      "src/infrastructure/child-claim.ts",
      "src/application/{build-look,build-calls,build-scale-to-zero,deployment}.ts",
      "src/turns/builds{,-executions,-forget,-liveness,-rows,-snapshots,-stamp}.ts",
      "src/infrastructure/sqlite/sqlite-served-builds.ts",
      // #1614: the lease row a build's stamp is checked against
      "src/infrastructure/stamp-fence.ts",
      "src/infrastructure/{queued-snapshots,sqlite/sqlite-queued-snapshots}.ts",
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
      "src/infrastructure/{pause-poll-state,pause-poll-transitions,pause-poll-fields}.ts",
    ],
  };
}

/**
 * The `spend` shard (#1356, split in #1609): what a call or a service cost and which usage counts — the usage record
 * and its multiset key, the cost of a call and of a service, the usage a checkpoint restores and a response reports,
 * and the spend of a queued child.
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
    ],
  };
}

/**
 * The `spend-budgets` shard (split from `spend`, #1609): the budget's profile, rules, periods, overlay, spend, and
 * deadline, and the run's budgets.
 */
export function spendBudgetsShard() {
  return {
    configFile: "vitest.mutation-spend-budgets.config.ts",
    mutate: [
      "src/application/budget-profile.ts",
      "src/budgets/{budget,budget-overlay,budget-period,budget-rules,budget-spend,execution-deadline}.ts",
      "src/run/{run-budgets,open-budgets,claimed-budgets}.ts",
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

/** The `shadow` shard (#1477): the frozen world and verdict of shadow replay. */
export function shadowShard() {
  return {
    configFile: "vitest.mutation-shadow.config.ts",
    mutate: [
      "src/eval/shadow/*.ts",
      // the record of the calls a replay serves: an action visit's and an A2A client's call's (#1586)
      "src/flow/runtime/runners/action-record.ts",
      "src/a2a/client/a2a-call-record.ts",
    ],
  };
}

/** The `features` shard (#1703): decision feature sets and the cassette's check. */
export function featuresShard() {
  return {
    configFile: "vitest.mutation-features.config.ts",
    mutate: [
      "src/llm/features/*.ts",
      "src/components/feature-sets.ts",
      "src/testing/vcr-feature-check.ts",
    ],
  };
}

export * from "./stryker-ranges-money.mjs";
export * from "./stryker-ranges-steer.mjs";
export * from "./stryker-ranges-root-queue.mjs";
export * from "./stryker-ranges-unleased-roots.mjs";
export * from "./stryker-ranges-once.mjs";
export * from "./stryker-ranges-fence.mjs";
export * from "./stryker-ranges-ledger.mjs";
export * from "./stryker-ranges-budget.mjs";
export * from "./stryker-ranges-whole.mjs";
export * from "./stryker-ranges-files.mjs";
export * from "./stryker-ranges-files-pii.mjs";
export * from "./stryker-ranges-cancel.mjs";
export * from "./stryker-ranges-pauses.mjs";
export * from "./stryker-ranges-erasure.mjs";
export * from "./stryker-ranges-dry-run.mjs";
export * from "./stryker-ranges-fork.mjs";
export * from "./stryker-ranges-undone-effects.mjs";
export * from "./stryker-ranges-replay.mjs";
export * from "./stryker-ranges-expectations.mjs";
export * from "./stryker-ranges-compression.mjs";
export * from "./stryker-ranges-migrations.mjs";
export * from "./stryker-ranges-http.mjs";
export * from "./stryker-ranges-deploy.mjs";
