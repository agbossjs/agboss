// The `budget-*` shards of #1366: the functions that refuse a step, a call or a reply for a budget, and count the spend a
// refusal travels with — in files with other code (split from stryker-ranges.mjs for max-lines).
import { wholeFile } from "./stryker-ranges-whole.mjs";

/**
 * The `budget-loop` shard (#1366): an agent's loop and its budgets — the check before each model call and the one
 * after it with what it cost, the model-call and tool-call limits, the exhausted signal on the calls in flight, the
 * spend of a tool, of the input's guardrails and files and of the judges counted at once (#338), the check before a
 * question is asked and the mesh budget a tool call hands on.
 */
export function budgetLoopShard() {
  return {
    configFile: "vitest.mutation-budget-loop.config.ts",
    mutate: [
      "src/graph/agent-loop/model-node.ts",
      "src/graph/agent-loop/tools-node.ts",
      "src/graph/agent-loop/input-node.ts",
      "src/graph/agent-loop/approval-node.ts",
      // the calls prepared before any approval (#1295c): the spend of their PII search and of the hooks' services
      "src/graph/agent-loop/prepare-node.ts",
      "src/graph/agent-loop/repeat-guard.ts",
      "src/graph/agent-loop/question-ask.ts",
      // what a move's call ids keep and the call that never reaches a tool (#1295c)
      "src/graph/agent-loop/move-entries.ts",
      "src/graph/agent-loop/call-output.ts",
      // a failure of the loop carries what it spent (#899, #1872)
      "src/graph/agent-loop/loop-records.ts",
      "src/graph/agent-loop/limits.ts",
      // a declared loop policy (#1525): the spin a run fails on and the spend its error carries
      "src/graph/agent-loop/loop-policy.ts",
      "src/graph/agent-loop/judge-budget.ts",
      // what a judge reads of the answer is left out: it is not spend, and its checks are those of the answer's shape
      ...wholeFile("src/graph/agent-loop/judge-node.ts", {
        answeredClassesOf:
          "names the class each value of the answer was given with, by the position of its answer tool: no number, limit, deadline, step count, spend, ledger id, fence or cancel is decided there",
        classAt:
          "picks one item's class out of that list: no number, limit, deadline, step count, spend, ledger id, fence or cancel is decided there",
        itemValuesOf:
          "takes the values out of a list answer's items for the judge: no number, limit, deadline, step count, spend, ledger id, fence or cancel is decided there",
        listClassOf:
          "names the one class a list judge reads its items as: no number, limit, deadline, step count, spend, ledger id, fence or cancel is decided there",
        judgedInputOf:
          "shapes the input one judge reads (the answer, its class, the task, the attempt number and the visit's tool calls, as the judge's own handler sees them): no limit is checked and no spend is counted there",
      }),
      "src/graph/agent-loop/mesh-call.ts",
    ],
  };
}

/**
 * The `budget-flow` shard (#1366): the flow's visits and its launches' budgets — the limits a visit checks and the
 * spend it and its owed undo carry, the exhausted signal a branch watches, the check before an arbiter's model
 * call and the spend of a guardrail on an answer's files.
 */
export function budgetFlowShard() {
  return {
    configFile: "vitest.mutation-budget-flow.config.ts",
    mutate: [
      "src/flow/runtime/visit-write.ts",
      "src/flow/runtime/visit.ts",
      "src/flow/runtime/visit-execute.ts",
      "src/flow/runtime/build-loops.ts",
      "src/flow/runtime/visit-reported.ts",
      "src/flow/runtime/visit-spent.ts",
      "src/flow/runtime/launch/branch-view.ts",
      "src/flow/runtime/launch/branch-signal.ts",
      "src/flow/runtime/launch/arbiters.ts",
      "src/flow/runtime/launch/arbiter-call.ts",
      "src/flow/runtime/launch/arbiter-live.ts",
      "src/flow/runtime/runners/answer-guard.ts",
    ],
  };
}

/**
 * The `budget-reply` shard (#1366): the reading of a free-text reply against the tree's budgets (#267 PR 3) — the
 * meter it is counted in, the check before its model call and the record of what it cost.
 */
export function budgetReplyShard() {
  return {
    configFile: "vitest.mutation-budget-reply.config.ts",
    mutate: ["src/app/reply-answer.ts", "src/channels/reply-reading.ts"],
  };
}

/**
 * The `channel-answers` shard (#1520, #1571): what a channel's message is matched to and what a person's reply to it is
 * read as — what is acknowledged and what is delivered again, the lookup that gives a pause's reference unmasked (never without a pause, a message or a channel named), its
 * page bound to its query, and the reply to the ask for missing inputs taken literally or not at all. A reply misread is
 * a wrong answer recorded; a lookup that matches too much answers another person's pause.
 */
export function channelAnswersShard() {
  return {
    configFile: "vitest.mutation-channel-answers.config.ts",
    mutate: [
      "src/app/channel-answers.ts",
      "src/app/channel-pauses.ts",
      "src/app/channel-seam.ts",
      "src/app/pause-page.ts",
      "src/application/channel-parts.ts",
      "src/channels/ask-interpreters.ts",
      "src/channels/missing-input-dto.ts",
      "src/channels/missing-input-format.ts",
      "src/channels/missing-input-reply.ts",
      "src/channels/spelled-reply.ts",
    ],
  };
}

/**
 * The `assembly-rules` shard (#1366, round 4 of acceptance X; split in four by #1356 after its cold run hit the 4 h
 * limit of a CI job): the assembly's rules on a limit or a price — the limits of the application and its providers'
 * timeouts and prices, the count limits of a flow and of a question tool, a question's deadline and working time, a
 * tool's expiry, a workflow's own history retention (#1318) — and the list that wires them in. Every file is mutated whole. Its parts: `assembly-flow` (a flow's
 * step and concurrency limits), `assembly-infra` (storage, tenants, providers, health) and `assembly-options` (the
 * option lists of the decorators).
 */
export function assemblyRulesShard() {
  return {
    configFile: "vitest.mutation-assembly-rules.config.ts",
    mutate: [
      "src/application/application-rules.ts",
      "src/application/limit-rules.ts",
      "src/application/recovery-options.ts",
      "src/application/limit-fields.ts",
      "src/application/run-ttl.ts",
      "src/application/history-ttl.ts",
      "src/channels/channel-rules.ts",
      "src/channels/pause-target-rules.ts",
      "src/channels/pause-setting-rules.ts",
      "src/flow/analyse/rules/options.ts",
      "src/channels/pause-timing-rules.ts",
      "src/components/tool-timeout-rules.ts",
    ],
  };
}

/**
 * The `assembly-flow` shard (#1356): a flow's step and concurrency limits at build time — the steps a run takes and
 * their default, the recursion and limit-handler rules (a side path's actions and what their `deps` spend, #1455 S7), the history's ttl and the strongly connected parts the
 * limits are held against.
 */
export function assemblyFlowShard() {
  return {
    configFile: "vitest.mutation-assembly-flow.config.ts",
    mutate: [
      "src/flow/analyse/rules/limit-handlers.ts",
      "src/flow/analyse/rules/limit-handler-spend.ts",
      "src/flow/analyse/rules/recursion.ts",
      "src/flow/analyse/steps.ts",
      "src/flow/analyse/steps-default.ts",
      "src/flow/analyse/rules/history-ttl.ts",
      "src/flow/analyse/strongly-connected.ts",
    ],
  };
}

/**
 * The `assembly-infra` shard (#1356): a provider's price, timeout and mode, the health check's timers, which storage
 * holds the leases, the idempotency keys and the retention (#1321), which database the forks of an IsolatedWorker
 * child share (#1286b) and the tenant gate of App (#1324e): a call that names no tenant is refused before any store
 * is read.
 */
export function assemblyInfraShard() {
  return {
    configFile: "vitest.mutation-assembly-infra.config.ts",
    mutate: [
      "src/models/provider-mode-rules.ts",
      "src/health/health-check.ts",
      "src/storage/storage-assembly.ts",
      "src/storage/storage-iam-rules.ts",
      "src/storage/storage-rules.ts",
      "src/storage/storage-secret-rules.ts",
      "src/storage/ttl-problem.ts",
      "src/application/isolated-storage.ts",
      "src/app/tenant-gate.ts",
      "src/application/tenant-gated-app.ts",
      "src/application/execution-listing.ts",
      "src/application/in-memory-queue-warnings.ts",
    ],
  };
}

/**
 * The `assembly-options` shard (#1356; #1313, #1318, #1324): an option a decorator does not take is refused (a
 * `maxToolCalls` that never limits, a `guardrail` that never guards): the rule and the helpers that read the key lists.
 */
export function assemblyOptionsShard() {
  return {
    configFile: "vitest.mutation-assembly-options.config.ts",
    mutate: [
      "src/application/unknown-option-rules.ts",
      "src/components/{decorator-options,option-keys}.ts",
    ],
  };
}

/**
 * The `assembly-option-lists` shard (#1356): the key list of each decorator's options, held equal to `keyof` its
 * options type, that the rule of `assembly-options` reads.
 */
export function assemblyOptionListsShard() {
  return {
    configFile: "vitest.mutation-assembly-option-lists.config.ts",
    mutate: ["src/components/option-lists/*.ts"],
  };
}

/**
 * The `assembly-bounds` shard (#1462): what bounds an execution in time and tokens — the timeout of an action and of
 * the code of a read-only component (the cascade, the rule, the run-time cut), a call's `maxTokens`, reasoning and
 * `maxModelCalls` (the rules and the bound that throws), what one model call can take at most (provider timeout,
 * stream ceiling, attempts, fallbacks, tokens) and the worst case of a start in seconds, output tokens and rollback.
 * Every file is mutated whole.
 */
export function assemblyBoundsShard() {
  return {
    configFile: "vitest.mutation-assembly-bounds.config.ts",
    mutate: [
      "src/flow/analyse/rules/action-timeout.ts",
      "src/components/code-timeout-rules.ts",
      "src/components/model-calls-rules.ts",
      "src/components/model-call-bound.ts",
      "src/models/token-bound-rules.ts",
      "src/models/call-bound.ts",
      "src/flow/analyse/most-steps.ts",
      "src/flow/analyse/worst-bounds.ts",
      "src/describe/worst-bounds.ts",
      "src/infrastructure/code-timeout.ts",
      "src/components/pause-code.ts",
      "src/components/permitted-ask.ts",
      "src/graph/agent-loop/judge-failure.ts",
    ],
  };
}
