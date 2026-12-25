/** The Stryker ranges of the `undone-effects` shard of `packages/agboss/stryker.config.mjs`. */

/**
 * The `undone-effects` shard (#1621) of `stryker.config.mjs`: who made an effect and who relies on it, the mark of its undo,
 * whether an undo runs, is skipped or waits for a person. A mutant here is a refund of what another one stands on, a second
 * refund, or a payment that is undone and still answered.
 */
export function undoneEffectsShard() {
  return {
    configFile: "vitest.mutation-undone-effects.config.ts",
    mutate: [
      "src/app/{fenced-scope,outbound-call-maker,outbound-call-reliance}.ts",
      "src/flow/context/{effect-makers,keyed-effects}.ts",
      "src/flow/runtime/compensation/{foreign-effects,mixed-kept,mixed-steps,output-needed,skipped-undo,step-effects}.ts",
      "src/flow/runtime/compensation/undo-{asks,choice,guard,left,marks,owner,person,target,verdict}.ts",
      "src/infrastructure/{attempt-owner,effect-undo,effect-undo-read,fenced-effect-writer,stored-effects}.ts",
      "src/infrastructure/in-memory-effect-{expiry,undo}.ts",
    ],
  };
}
