// The shards of the language's own claims (#1457): the static guarantees S1-S9 and statelessness (#1455, #1460), the scope
// runtime, the DTOs and the effect guard. Each is a shard like the money and fence ones: every mutant killed, or justified
// where it stands; a file one of them mutates leaves `NON_SHARDED_SRC` (tests/docs/non-sharded-src.ts).

/**
 * The `flow-compensation` shard (#1457, S6): the compensation analysis — every action that wrote has an undo on the path that
 * can fail after it, the undo's own claims, what a child's failure leaves to undo.
 */
export function flowCompensationShard() {
  return {
    configFile: "vitest.mutation-flow-compensation.config.ts",
    mutate: [
      "src/flow/analyse/{compensation,compensation-walk}.ts",
      "src/flow/analyse/rules/{compensation,compensation-inputs,child-failure,errors}.ts",
    ],
  };
}
