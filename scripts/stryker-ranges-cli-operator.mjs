/**
 * The `operator` shard of the CLI (#1624): `agboss pauses`, `agboss threads`, `agboss reflect` and `agboss db` — what each says it will not do without
 * a confirmation, the actor and the override of an owner, the id of a pause that is not shown unless asked, the verbs'
 * flags and what they hand to the operator surface, the duration flag, the `--limit` of a listing, and what a refusal of
 * the application is as the CLI tells it (a usage error or a conflict, never an internal one). `operator-surface.ts`
 * and `local-surface.ts` are reviewed in `tests/docs/non-sharded-src.ts`.
 */
export function operatorShard() {
  return {
    configFile: "vitest.mutation-operator.config.ts",
    mutate: [
      "src/cli/assignment.ts",
      "src/cli/duration-option.ts",
      "src/cli/operator-options.ts",
      "src/db-assigned-pauses.ts",
      "src/db.ts",
      "src/operator/redact.ts",
      "src/operator/refusals.ts",
      "src/operator/plan.ts",
      // #1626: `--remote`: where a command goes, the token's source, the control plane's client and its answers as the CLI's errors
      "src/operator/control-app.ts",
      "src/operator/open-surface.ts",
      "src/operator/remote-answer.ts",
      "src/operator/remote-client.ts",
      "src/operator/remote-control.ts",
      "src/operator/remote-lines.ts",
      "src/operator/remote-options.ts",
      "src/operator/remote-outcome.ts",
      "src/operator/remote-records.ts",
      "src/operator/remote-schedules.ts",
      "src/operator/remote-stream.ts",
      "src/operator/remote-surface.ts",
      "src/operator/remote-calls.ts",
      "src/operator/remote-experiments.ts",
      "src/operator/remote-reflection.ts",
      "src/operator/remote-values.ts",
      "src/operator/token-source.ts",
      "src/pauses-answer.ts",
      "src/pauses-change.ts",
      "src/pauses.ts",
      "src/reflect.ts",
      "src/cli/time-options.ts",
      "src/threads.ts",
    ],
  };
}

/**
 * The `executions-fork` shard (#1621): what `agboss executions fork` asks for (a dry run unless told and confirmed), whose
 * thread it says it is, the records it reads, and what it prints of the source and of a refusal. A mutant here is a live
 * fork nobody confirmed, or an effect it does not name.
 */
export function executionsForkShard() {
  return {
    configFile: "vitest.mutation-executions-fork.config.ts",
    mutate: [
      "src/cli/thread-caller.ts",
      "src/executions/fork.ts",
      "src/executions/fork-records.ts",
      "src/executions/fork-refusals.ts",
      "src/executions/fork-report.ts",
      "src/executions/fork-request.ts",
    ],
  };
}

/** The `executions-watch` shard (#1613): `agboss executions watch` and the live timeline inspector, as `stryker-shards.mjs` names it. */
export function executionsWatchShard() {
  return {
    configFile: "vitest.mutation-executions-watch.config.ts",
    mutate: [
      "src/executions/watch.ts",
      "src/cli/printable.ts",
      "src/live/inspector.ts",
      "src/live/inspector-start.ts",
    ],
  };
}
