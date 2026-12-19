// The CLI shards of the static source digest (#1467, ADR-0038): its grammar and the digests built on it. The closure
// walk under them is `source-digest-closure` in `packages/agboss-cli/stryker-shards.mjs` (it names functions by range).

/** The `source-digest-grammar` shard: the positive grammar of the digest, what a case's, suite's or judge's code may say. */
export function grammarShard() {
  return {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/eval/source-digest/{grammar,grammar-*,bare-names,framework-names,opaque,unvouched,sourced,types}.ts",
    ],
  };
}

/** The `source-digest` shard: the digests of cases, suites, datasets and judges. */
export function digestsShard() {
  return {
    configFile: "vitest.mutation-source-digest.config.ts",
    mutate: [
      "src/eval/source-digest/{static-digests,suite-*,dataset-digests,judge-digests,data-files}.ts",
    ],
  };
}
