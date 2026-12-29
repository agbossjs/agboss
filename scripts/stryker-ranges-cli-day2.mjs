/**
 * The Stryker ranges of the three `day2-*` shards of `packages/agboss-cli/stryker-shards.mjs`
 * (split from `day2`, #1625, which exceeded the 240-minute job limit). The commands' glue (`rename.ts`,
 * `remove.ts`, `inspect/`, `test-cli.ts`) is reviewed in `tests/docs/non-sharded-src.ts`.
 */

/**
 * The MCP server (`mcp-cli`): the JSON-RPC framing, the tools read from `COMMANDS`, the folder a call is
 * confined to, the environment, the turn and the process of a call (#1625).
 */
export function day2McpShard() {
  return {
    configFile: "vitest.mutation-day2-mcp.config.ts",
    mutate: [
      "src/mcp-cli/{argument-values,call,call-env,call-queue,call-remote,confine,failed-envelope,fresh-run,handle,record,refused-options,server,stdio-jsonrpc,stdout-isolated,tool-schemas}.ts",
    ],
  };
}

/**
 * `rename` and `remove` (the names, the edits, the unwiring, the moved files' paths, the all-or-nothing write,
 * the check of the edited project, workflow scope) and `generate openapi --sync` (the provenance line, the diff
 * of the operations, the options a person put on a tool) (#1625).
 */
export function day2RefactorShard() {
  return {
    configFile: "vitest.mutation-day2-refactor.config.ts",
    mutate: [
      "src/refactor/{canonical-json,confirm,edits,inside,ledger,moves,names,own-files,rename-scripts,safe-fs,specifiers,symbol-refs,transaction,unwire,verify-virtual,virtual-workspace}.ts",
      "src/targets/workflow-scope.ts",
      "src/openapi-sync/{files,keep,provenance,removed,sync}.ts",
    ],
  };
}

/**
 * `agboss test` (the report read from the runner's JSON, the names resolved to the tests that cover them,
 * component target matching, and the sealed process of a proof with no test) (#1625).
 */
export function day2TestShard() {
  return {
    configFile: "vitest.mutation-day2-test.config.ts",
    mutate: [
      "src/targets/component-targets.ts",
      "src/test/{child-entry,direct-proofs,proof-failures,proof-process,prove,run-child,run-proofs,seal,seal-permissions,seal-sqlite,sealed-error,summaries,targets,vitest-json}.ts",
    ],
  };
}
