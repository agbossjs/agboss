import { McpError } from "../../core/error-families/remote-errors.js";
import { AGBossError } from "../../core/errors.js";

/**
 * What a failed `tools/call` says (#1619): whether the call certainly did not run. The model that made
 * the call reads the sentence; an action reads `isNotExecuted`.
 */

/** The sentence of a call that may have run: what its model must know before it calls again. */
export const MAY_HAVE_RUN =
  "the MCP server failed the call: it may have run, so it must not be made again before its effect is checked";

/** The sentence of an answer that does not fit: the server's tool ran, and a second call would give no better one. */
export const HAS_RUN =
  "the MCP server's tool has run, but its answer does not fit the output declared for it: what the call did stands, so it must not be made again for the answer";

/** The call certainly did not run: the server was not reached, or could not read it. Its words, or the network's, are for the model only. */
export class McpCallRefused extends Error {
  override name = "McpCallRefused";
}

/**
 * The call was not sent: its arguments break the `inputSchema` that the server listed for the tool
 * (#1843). `differences` are for the model that wrote the arguments; an action reads the tool's name only.
 */
export class McpArgumentsRefused extends McpCallRefused {
  override name = "McpArgumentsRefused";

  constructor(
    readonly tool: string,
    differences: readonly string[],
  ) {
    super(
      `the call was not sent: its arguments do not match the inputSchema of ${tool}: ${differences.join("; ")}`,
    );
  }
}

/**
 * The error of a failed call: the abort's reason and the framework's own errors as they are; a call
 * that certainly did not run with the server's words; any other as one that may have run, without
 * them.
 */
export function callFailureOf(
  error: unknown,
  signal: AbortSignal,
  isNotExecuted: boolean,
): unknown {
  if (signal.aborted) return signal.reason;
  // another call's proof, made on the way to this one (`getHeaders()`), says nothing of this one
  const isForeignProof = !isNotExecuted && Reflect.get(Object(error), "isNotExecuted") === true;
  if (error instanceof AGBossError && !isForeignProof) return error;
  // no cause: the SDK's error quotes the answer, a gateway's page or an echoed token among them
  if (!isNotExecuted) return new McpError.Unavailable({ message: MAY_HAVE_RUN });
  return new McpCallRefused(error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}
