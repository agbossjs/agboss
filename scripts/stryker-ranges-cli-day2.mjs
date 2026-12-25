/**
 * The `day2` shard of the CLI (#1625): what the commands a coding agent operates the project with claim, as the tests that
 * kill their mutants read it — the MCP server (`mcp-cli`: the JSON-RPC framing, the tools read from `COMMANDS`, the
 * folder a call is confined to, the environment, the turn and the process of a call), `rename` and `remove` (the names, the edits, the
 * unwiring, the moved files' paths, the all-or-nothing write, the check of the edited project), `agboss test` (the
 * report read from the runner's JSON, the names resolved to the tests that cover them, the sealed process of a
 * proof with no test) and `generate openapi --sync`
 * (the provenance line, the diff of the operations, the options a person put on a tool). The commands' glue
 * (`rename.ts`, `remove.ts`, `inspect/`, `test-cli.ts`) is reviewed in `tests/docs/non-sharded-src.ts`.
 */
export function day2Shard() {
  return {
    configFile: "vitest.mutation-day2.config.ts",
    mutate: [
      "src/mcp-cli/{argument-values,call,call-env,call-queue,call-remote,confine,failed-envelope,fresh-run,handle,record,refused-options,server,stdio-jsonrpc,stdout-isolated,tool-schemas}.ts",
      "src/refactor/{canonical-json,confirm,edits,inside,ledger,moves,names,safe-fs,specifiers,symbol-refs,transaction,unwire,verify-virtual,virtual-workspace}.ts",
      "src/targets/{component-targets,workflow-scope}.ts",
      "src/test/{child-entry,direct-proofs,proof-failures,proof-process,prove,run-child,run-proofs,seal,seal-permissions,seal-sqlite,sealed-error,summaries,targets,vitest-json}.ts",
      "src/openapi-sync/{files,keep,provenance,removed,sync}.ts",
    ],
  };
}
