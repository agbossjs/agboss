import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the A2A server (#824, shard `a2a-server` of `stryker.config.mjs`): the
 * server over its JSON-RPC binding and the official SDK client — accept, follow-ups, cancel, the
 * waits and streams, ListTasks — and the assembly rule on where an application keeps its A2A
 * tasks. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/a2a/server/*.test.ts",
      // #1614: an Ingress instance queues a task's root and records a follow-up's answer
      "tests/a2a/ingress-task-enqueue.test.ts",
      "tests/a2a/a2a-task-store-rule*.test.ts",
      // #810: the mesh end to end
      "tests/a2a/mesh/*.test.ts",
      // #1320: the signed HTTP request — every refusal, the replay, the MCP endpoints' gate
      "tests/mesh/mesh-http.test.ts",
      "tests/mcp/mcp-http-gate.test.ts",
      // #859: file parts in messages and artifacts
      "tests/a2a/files/*.test.ts",
      // #860: the direct replies' server path and the store rules
      "tests/a2a/direct/*.test.ts",
      // #1356: the MCP endpoint (#1319) and the mesh HTTP (#1320): sessions, limits, identity, the listener's authenticator
      "tests/mcp/mcp-http-*.test.ts",
      "tests/mcp/mcp-session-*.test.ts",
      "tests/mcp/mcp-call-frame-ids.test.ts",
      "tests/a2a/a2a-listener-authenticator.test.ts",
      "tests/mesh/*.test.ts",
    ],
  },
});
