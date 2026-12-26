// The shards of #1366: what is counted once in a child's execution, and in a call across the mesh (split from stryker-config for max-lines, re-exported by stryker-ranges.mjs).

/**
 * The `once-state` shard (#1366): the channels of the two states every pass of an execution reads and writes —
 * what each starts as and how an update joins what it holds (the spend appended, the counters added).
 */
export function onceStateShard() {
  return {
    configFile: "vitest.mutation-once-state.config.ts",
    mutate: ["src/flow/runtime/state.ts", "src/graph/agent-loop/state.ts"],
  };
}

/** The `once-child-step` shard (split from `once-child`). */
export function onceChildStepShard() {
  return {
    configFile: "vitest.mutation-once-child-step.config.ts",
    mutate: [
      "src/flow/runtime/child.ts",
      "src/flow/runtime/child-value.ts",
      "src/flow/runtime/answered-interrupts.ts",
      "src/flow/runtime/given-up.ts",
      // #1861: a stop read back from a record, and what a child that failed in a stopped tree ends with
      "src/flow/runtime/recorded-end.ts",
      "src/flow/runtime/child-stopped.ts",
    ],
  };
}

/** The `once-child-remote` shard (split from `once-child`). */
export function onceChildRemoteShard() {
  return {
    configFile: "vitest.mutation-once-child-remote.config.ts",
    mutate: [
      "src/flow/runtime/remote/remote-child.ts",
      "src/flow/runtime/remote/remote-state.ts",
      "src/flow/runtime/remote/remote-claim.ts",
      "src/flow/runtime/remote/remote-wait.ts",
      "src/flow/runtime/remote/remote-child-parked.ts",
      "src/flow/runtime/remote/children-settling.ts",
      "src/flow/runtime/remote/child-tree.ts",
    ],
  };
}

/** The `once-child-worker` shard (split from `once-child`). */
export function onceChildWorkerShard() {
  return {
    configFile: "vitest.mutation-once-child-worker.config.ts",
    mutate: [
      // #1882: whether anyone runs a claimed child, and a lost worker told of
      "src/application/child-idle.ts",
      "src/application/child-settling.ts",
      "src/application/instance-step-slots.ts",
      "src/app/remote/child-end-event.ts",
      "src/app/remote/queued-child-run.ts",
      "src/app/remote/queued-child-context.ts",
      "src/app/remote/queued-child-pass.ts",
      "src/app/remote/queued-child-failure.ts",
      "src/app/remote/queued-child-stream-config.ts",
    ],
  };
}

/** The `once-child-settled` shard (split from `once-child`). */
export function onceChildSettledShard() {
  return {
    configFile: "vitest.mutation-once-child-settled.config.ts",
    mutate: [
      // #1850: an end waits for the children other instances run, and what a lost one had under way is kept
      "src/app/remote/settled-children.ts",
      "src/app/remote/children-ahead.ts",
      "src/app/remote/children-spend-wait.ts",
      "src/app/remote/child-losses.ts",
      "src/app/remote/child-take.ts",
      "src/app/remote/child-returns.ts",
    ],
  };
}

/** The `once-child-owed` shard (split from `once-child`). */
export function onceChildOwedShard() {
  return {
    configFile: "vitest.mutation-once-child-owed.config.ts",
    mutate: [
      "src/app/remote/effects-under-way.ts",
      "src/app/remote/child-effects-kept.ts",
      "src/app/remote/owed-report.ts",
      "src/infrastructure/execution-history-owed.ts",
      "src/infrastructure/in-memory-history-rows.ts",
    ],
  };
}

/**
 * The `once-mesh` shard (#1366): an outbound call's envelope, a trusted MCP call that runs once and the signed report it returns (the spend a trusted caller charges from) — with the stores
 * whose `saveIfAbsent` is that once-only claim (#1374): in SQLite it is the whole guarantee, no lease stands behind it.
 */
export function onceMeshShard() {
  return {
    configFile: "vitest.mutation-once-mesh.config.ts",
    mutate: [
      "src/mesh/outbound-mesh.ts",
      "src/mcp/mcp-dedupe.ts",
      "src/mcp/mcp-run-report.ts",
      // the identity and ledger key of one MCP call, keyless included: two calls never share one (#1319)
      "src/components/mcp-call-identity.ts",
      "src/infrastructure/mesh-request.repository.ts",
      "src/infrastructure/sqlite/sqlite-mesh-request.repository.ts",
    ],
  };
}
