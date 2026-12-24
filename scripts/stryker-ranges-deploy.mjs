// The mutation shard of the deployment rules (#1617), apart from stryker-ranges.mjs, which holds the file-size limit.
/**
 * The `deploy-rules` shard (#1617): what `agboss deploy` decides — the facts read from the application, the manifests
 * written for each platform, their reading (YAML 1.2 by the `yaml` package, each value by its type: what cannot be read is a
 * problem, never a default) and the rules `agboss deploy check` proves a manifest by — the time an instance is given to stop,
 * the liveness window against a takeover, the probes, SQLite on more than one pod or on no volume, request billing on a
 * worker, scale to zero and the connection budget. A rule that passes a manifest that drifts is a pod killed while it holds a
 * lease, a database file lost or a database out of connections: no mutant lives.
 */
export function deployRulesShard() {
  return {
    configFile: "vitest.mutation-deploy-rules.config.ts",
    mutate: ["src/deploy/*.ts"],
  };
}

/**
 * The `cli-deploy` shard (#1617): `agboss deploy generate | check` and `agboss check --deployment` — the options, the
 * refusal to write what breaks a rule or to overwrite, the exit of a drifted manifest, and what the commands and their
 * codes say.
 */
export function cliDeployShard() {
  return {
    configFile: "vitest.mutation-deploy.config.ts",
    mutate: [
      "src/deploy.ts",
      "src/cli/deploy-{commands,files,options}.ts",
      "src/cli/cli-codes-deploy.ts",
      "src/cli/cli-codes-deploy-unverified.ts",
    ],
  };
}
