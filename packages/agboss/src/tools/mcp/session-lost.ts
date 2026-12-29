/**
 * The server answered 404 to a `tools/call` that carried its session's id: it knows the session no more (#1609). The message
 * holds the server's words, which only a call that certainly did not run shows its model (`callFailureOf`).
 */
export class McpSessionLost extends Error {
  override name = "McpSessionLost";

  constructor(
    answer: string,
    /** Whether the call may be made again in a new session: the rule of a request sent again (`mayRepeatMcp`). */
    readonly mayRepeat: boolean,
  ) {
    super(`the MCP server knows the session no more: ${answer}`);
  }
}
