// The mutation shard of the deployment rules (#1617), apart from stryker-ranges.mjs, which holds the file-size limit.
/**
 * The `deploy-rules` shard (#1617): the rules `agboss deploy check` proves a manifest by — the time an instance is given to
 * stop, the liveness window against a takeover, the probe paths, SQLite on more than one pod, request billing on a worker,
 * scale to zero and the connection budget. A rule that passes a manifest that drifts is a pod killed while it holds a lease or
 * a database out of connections: no mutant lives.
 */
export function deployRulesShard() {
  return {
    configFile: "vitest.mutation-deploy-rules.config.ts",
    mutate: ["src/deploy/deploy-rules.ts"],
  };
}
