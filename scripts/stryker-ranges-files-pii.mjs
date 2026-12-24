// The `files` and `pii` mutation shards (#1696, split from `files-pii`), apart from stryker-ranges.mjs for max-lines.

/** The `files` shard (#1269, split from `files-pii` in #1696) of `stryker.config.mjs`: the files for models. */
export function filesShard() {
  return {
    configFile: "vitest.mutation-files.config.ts",
    mutate: [
      "src/files/*.ts",
      // #899: the files of a tool's results as the model's messages: their limits, their masking and what reading them cost
      "src/graph/agent-loop/collect-files.ts",
    ],
  };
}

/** The `pii` shard (#1269, split from `files-pii` in #1696) of `stryker.config.mjs`: the PII key hierarchy and what it masks. */
export function piiShard() {
  return {
    configFile: "vitest.mutation-pii.config.ts",
    mutate: [
      // the keys and tokens; the hashing, the masking and the spend of the policies' model detectors, taken up by a search
      // and carried by a refusal; #1713: an embedding's placeholders (no token), what an action's model calls read through
      "src/pii/{key-hierarchy,tokens,policy-set,policy-searches,policy-hash,placeholder-reading,action-reading}.ts",
      // the masking of a text under the policies: the lines of its walk, where a mutant is a value that goes unmasked
      "src/pii/masking.ts:55-100",
      // #1703: media in a decision's state PII cannot mask (the guard), and the builders that refuse an address
      "src/{llm/{decision-media,media-audit},pii/decision-media-guard}.ts",
      // #1301: what a sensitive field of a stored output or start line shows — a token or a mask, never the value;
      // #1689: what an observer sees of a value — a heavy DTO field as its summary, a file never as its bytes
      "src/pii/{final-output-mask,hidden-on-failure,observed-value,parsed-json,sensitive-parts}.ts",
      "src/app/{history-finish,history-flow-part}.ts",
      // #1401: a checkpoint sealed at rest under the piiSecret, and its infrastructure (the rule `pii-secret-rule.ts` is reviewed as not sharded)
      "src/{app/sealed-checkpointer,application/sealed-infrastructure}.ts",
      // #1763: an outbound call's request, result and error text sealed at rest, and what a record and an operator's read show of them
      "src/app/{sealed-outbound-calls,outbound-call-envelope,outbound-call-masks}.ts",
      "src/pii/{sensitive-names,spoken-names,text-reading,known-values,known-records,a2a-call-mask}.ts",
    ],
  };
}
