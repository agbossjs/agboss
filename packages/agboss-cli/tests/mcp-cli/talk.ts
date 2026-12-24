/** Shared by the mcp-cli tests: sends JSON-RPC lines to an in-process server and reads what it wrote. */
import { PassThrough } from "node:stream";
import { COMMANDS } from "../../src/cli/commands.js";
import type { CliIo } from "../../src/cli/context.js";
import { runCli } from "../../src/cli/run-cli.js";
import type { McpServerOptions } from "../../src/mcp-cli/call.js";
import { serveMcp } from "../../src/mcp-cli/server.js";

export interface Reply {
  readonly id: number | null;
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}

/** Sends the lines to a server and returns what it wrote on its stdout, one parsed message per line. */
export async function talk(
  lines: readonly unknown[],
  overrides: Partial<McpServerOptions> = {},
  rawLines: readonly string[] = [],
  env: NodeJS.ProcessEnv = {},
): Promise<{ readonly replies: Reply[]; readonly stdout: string; readonly stderr: string }> {
  let stdout = "";
  let stderr = "";
  const input = new PassThrough();
  const io: CliIo = {
    stdout: { write: (text: string) => (stdout += text) },
    stderr: { write: (text: string) => (stderr += text) },
    env,
    cwd: process.cwd(),
    registerTypeScript: false,
  };
  const done = serveMcp(
    {
      commands: COMMANDS,
      io,
      readOnly: false,
      cwd: process.cwd(),
      version: "0.0.0",
      run: runCli,
      // in this process too, unless the test says otherwise: what a real server does is mcp-cli-fresh-code.test.ts
      runFresh: overrides.run ?? runCli,
      secretVariables: [],
      inputGraceMs: 60_000,
      ...overrides,
    },
    input,
  );
  for (const line of [...lines.map((one) => JSON.stringify(one)), ...rawLines])
    input.write(`${line}\n`);
  input.end();
  await done;
  const replies = stdout
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Reply);
  return { replies, stdout, stderr };
}

export const request = (id: number, method: string, params?: unknown): Record<string, unknown> => ({
  jsonrpc: "2.0",
  id,
  method,
  ...(params === undefined ? {} : { params }),
});
