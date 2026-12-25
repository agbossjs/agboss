// The shards of the language's own claims (#1457): the static guarantees S1-S9 and statelessness (#1455, #1460), the scope
// runtime, the DTOs and the effect guard. Each is a shard like the money and fence ones: every mutant killed, or justified
// where it stands; a file one of them mutates leaves `NON_SHARDED_SRC` (tests/docs/non-sharded-src.ts).

/**
 * The `flow-data` shard (#1457, S2, S3): the data-flow engine — what a node's inputs are on every path to it, who writes each
 * slot, what a write outdates, the walk of the flow's paths (`walk*`) — and the rules over it: inputs there, inputs current.
 */
export function flowDataShard() {
  return {
    configFile: "vitest.mutation-flow-data.config.ts",
    mutate: [
      "src/flow/analyse/{dataflow,fields,derived-writes,outdating,projection,scope,slices,join-groups}.ts",
      "src/flow/analyse/{walk,walk-cursor,walk-launch,walk-one-of,walk-parallel,walk-quorum,walked-flow}.ts",
      "src/flow/analyse/rules/{data-inputs,data-outputs,outdated,branch-outdating,quorum-inputs,context}.ts",
    ],
  };
}

/**
 * The `flow-compensation` shard (#1457, S6): the compensation analysis — every action that wrote has an undo on the path that
 * can fail after it, the undo's own claims, what a child's failure leaves to undo.
 */
export function flowCompensationShard() {
  return {
    configFile: "vitest.mutation-flow-compensation.config.ts",
    mutate: [
      "src/flow/analyse/{compensation,compensation-parts,compensation-state,compensation-walk}.ts",
      "src/flow/analyse/rules/{compensation,compensation-findings,compensation-inputs,child-failure,errors}.ts",
    ],
  };
}

/**
 * The `scope-runtime` shard (#1457, S2, S3): what a node reads from its path's slots and what an edge writes into them,
 * the outdating cascade of a write and the hydration of a read value. A value read that is not current, or a cascade that
 * stops early, is an input the language said was there and was not.
 */
export function scopeRuntimeShard() {
  return {
    configFile: "vitest.mutation-scope-runtime.config.ts",
    mutate: [
      "src/flow/runtime/scope.ts",
      "src/flow/runtime/missing-input.ts",
      "src/flow/runtime/scope-metadata.ts",
      "src/flow/runtime/outdating.ts",
      "src/flow/runtime/shape-hydration.ts",
      "src/flow/metadata.ts",
    ],
  };
}

/**
 * The `dto` shard (#1457, decisions 32 & 43 of #1453): the DTO declarations, the schema they make, validation and hydration
 * of a value against it, and the redaction of one. A shape that accepts what it declared against is a model's wrong answer
 * let through.
 */
export function dtoShard() {
  return {
    configFile: "vitest.mutation-dto.config.ts",
    mutate: ["src/dto/**/*.ts"],
  };
}

/**
 * The `flow-bounds` shard (#1457, S5): the worst case of a call in steps, executions and depth (the children it launches,
 * a recursion) and the depth of a path's nesting. The steps' own weights (`most-steps`, `worst-bounds`) and the timeout rule are the
 * `assembly-bounds` shard's.
 */
export function flowBoundsShard() {
  return {
    configFile: "vitest.mutation-flow-bounds.config.ts",
    mutate: ["src/flow/analyse/worst-case.ts", "src/flow/analyse/rules/depth.ts"],
  };
}

/**
 * The `flow-shape` shard (#1457, S1, S4, S8): the flow's graph — every node reached and continued to a finish, `oneOf`, router
 * and arbiter exhaustiveness, the names and wiring the assembly checks.
 */
export function flowShapeShard() {
  return {
    configFile: "vitest.mutation-flow-shape.config.ts",
    mutate: [
      "src/flow/analyse/{analyse,flow-graph,nodes,labels,one-of,remind-before}.ts",
      "src/flow/analyse/rules/{one-of,graph,cycles,arbiters,routers,placement,names,models,text-agents,judge-family,dto-cycles,dto-one-of}.ts",
    ],
  };
}

/**
 * The `flow-launch` shard (#1457, S4, S5): launches, quorums, child workflows and recursion — where a branch joins, which
 * children a flow starts, how deep a recursion may go.
 */
export function flowLaunchShard() {
  return {
    configFile: "vitest.mutation-flow-launch.config.ts",
    mutate: [
      "src/flow/analyse/{launches,quorum-joins,children,child-placements,child-workflow,recursion}.ts",
      "src/flow/analyse/rules/{launches,quorum,children}.ts",
    ],
  };
}
