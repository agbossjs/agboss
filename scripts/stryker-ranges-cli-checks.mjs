// The CLI shards of two checks the CLI makes about code it did not write (#1485, #1610): a package that is not the
// framework's own build passing the supply-chain gate, or a component that writes to the global console unflagged.

/**
 * The `supply-chain` shard (#1485): what decides that an `@agboss/*` package is the framework's own build — the
 * lockfile readers, the claims a statement must make, the Sigstore glue, the stage and its signed exceptions. A claim
 * that is not checked is a compromised package that passes the gate. `network-ports.ts` only declares the two ports
 * the stage's network calls go through and is reviewed in `tests/docs/non-sharded-src.ts`.
 */
export function supplyChainShard() {
  return {
    configFile: "vitest.mutation-supply-chain.config.ts",
    mutate: ["src/supply-chain/*.ts", "!src/supply-chain/network-ports.ts"],
  };
}

/** The `raw-console` shard (#1610): the warning `[log.raw-console]` — which component writes to the global console, through which helper. */
export function rawConsoleShard() {
  return {
    configFile: "vitest.mutation-raw-console.config.ts",
    mutate: ["src/analysis/console-check.ts", "src/cli/check-raw-console.ts"],
  };
}
