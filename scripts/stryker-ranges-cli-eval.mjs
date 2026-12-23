// The CLI shards of the eval gates (#726) and the eval triage (#1558): a regressed model switch that passes, a period spent past its limit or a drift
// issue opened twice is a gate that lets through what it was set to stop: no mutant lives.

/**
 * The `eval-gates` shard (#726): the model-switch gate's verdicts over the matrix and the shadow report (a report that is
 * no evidence must block), the period spend ledger (a reservation, its settlement, the clamp, the race between two runs)
 * and its stores, and the notifications.
 */
export function evalGatesShard() {
  return {
    configFile: "vitest.mutation-eval-gates.config.ts",
    mutate: [
      "src/cli/check-period-budget.ts",
      "src/cli/gate-eval-gated.ts",
      "src/cli/gate-model-switch-input.ts",
      "src/cli/gate-model-switch.ts",
      "src/cli/gate-notify-github.ts",
      "src/cli/gate-notify-text.ts",
      "src/cli/gate-notify.ts",
      "src/cli/gate-period-budget.ts",
      "src/cli/gate-period-caps.ts",
      "src/cli/gate-stage-spend.ts",
      "src/cli/gates-policy-lines.ts",
      "src/eval/model-switch-gate.ts",
      "src/eval/period-spend-ledger.ts",
      "src/eval/period-spend-store.ts",
    ],
  };
}

/**
 * The `eval-triage` shard (#1558): the precheck order that locks an invariant into regression, the clusters, the closed
 * questions and the plan hash that binds an answer to them, the answers' checks and the drafts they make — a mutant no
 * test kills is an invariant offered as an intent change, a "not sure" taken for a yes, a statement invented or an answer
 * applied to another plan.
 */
export function evalTriageShard() {
  return {
    configFile: "vitest.mutation-eval-triage.config.ts",
    mutate: [
      "src/eval/triage-answers.ts",
      "src/eval/triage-apply.ts",
      "src/eval/triage-clusters.ts",
      "src/eval/triage-drafts.ts",
      "src/eval/triage-questions.ts",
      "src/eval/triage-write.ts",
    ],
  };
}

/**
 * The CLI's observability shard (#1612, `cli-observability`; kept here, not in `stryker-shards.mjs`, for that file's line limit): the builders of
 * the OpenTelemetry Collector config, the Prometheus rules and the Grafana dashboard of an application's metrics, and the offline check that fails a summed
 * cluster gauge, a missing file and a drift. The tests that kill its mutants are `vitest.mutation-observability.config.ts`'s.
 */
export function observabilityShard() {
  return {
    configFile: "vitest.mutation-observability.config.ts",
    mutate: ["src/observability/*.ts", "src/observability.ts"],
  };
}

/**
 * The `eval-shadow` shard (#1477): the cap `agboss eval shadow-replay` refuses to run without, the report and its budget
 * failure, the lines a person reads.
 */
export function evalShadowShard() {
  return {
    configFile: "vitest.mutation-eval-shadow.config.ts",
    mutate: [
      "src/eval/shadow-judges.ts",
      "src/eval/shadow-lines.ts",
      "src/eval/shadow-options.ts",
      "src/eval/shadow-report.ts",
    ],
  };
}
