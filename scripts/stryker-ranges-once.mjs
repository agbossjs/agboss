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

/**
 * The `once-child` shard (#1366): a child's step in its parent, a child on any instance as its parent waits for it,
 * the queued child's pass on its worker (which spend it starts from) and the end its worker announces.
 */
export function onceChildShard() {
  return {
    configFile: "vitest.mutation-once-child.config.ts",
    mutate: [
      "src/flow/runtime/child.ts",
      "src/flow/runtime/{child-value,answered-interrupts}.ts",
      "src/flow/runtime/{given-up,remote/remote-child,remote/remote-state,remote/remote-claim,remote/remote-wait,remote/remote-child-parked,remote/children-settling,remote/child-tree}.ts",
      // #1861: a stop read back from a record, and what a child that failed in a stopped tree ends with
      "src/flow/runtime/{recorded-end,child-stopped}.ts",
      // #1882: whether anyone runs a claimed child, and a lost worker told of
      "src/application/child-idle.ts",
      "src/app/remote/{child-end-event,queued-child-run,queued-child-context,queued-child-pass,queued-child-failure,queued-child-stream-config}.ts",
      // #1850: an end waits for the children other instances run, and what a lost one had under way is kept
      "src/app/remote/{settled-children,children-ahead,children-spend-wait,child-losses,child-take,child-returns,effects-under-way,child-effects-kept,owed-report}.ts",
      "src/infrastructure/{execution-history-owed,in-memory-history-rows}.ts",
      "src/application/{child-settling,instance-step-slots}.ts",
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
