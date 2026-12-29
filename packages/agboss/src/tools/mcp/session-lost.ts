/**
 * The server answered 404 to a `tools/call` that carried its session's id (#1609): it knows the session no more, or it is not
 * this caller's — an AGBoss listener says so of a session another identity opened —, so `McpSession` asks before it gives the
 * session up. The message holds the server's words, which only a call that certainly did not run shows its model (`callFailureOf`).
 */
export class McpSessionLost extends Error {
  override name = "McpSessionLost";

  constructor(
    answer: string,
    /** Whether the call may be made again in a new session: the rule of a request sent again (`mayRepeatMcp`). */
    readonly mayRepeat: boolean,
  ) {
    super(`the MCP server knows no such session of this caller: ${answer}`);
  }
}
