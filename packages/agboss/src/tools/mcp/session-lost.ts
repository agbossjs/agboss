/**
 * The server answered 404 to a `tools/call` that carried its session's id (#1609): it knows the session no more, or it is not
 * this caller's — an AGBoss listener says so of a session another identity opened —, so `McpSession` asks before it gives the
 * session up. The message holds the server's words, which only a call that certainly did not run shows its model (`callFailureOf`).
 */
export class McpSessionLost extends Error {
  override name = "McpSessionLost";

  constructor(
    private readonly answer: string,
    /** Whether the call may be made again in a new session: the rule of a request sent again (`mayRepeatMcp`). */
    readonly mayRepeat: boolean,
    /** Its opener was told since that the session is open: the 404 was about who made this call. */
    readonly isAnothers = false,
  ) {
    super(`the MCP server knows no such session of this caller: ${answer}`);
  }

  /** The same, once the opener was told that the session is open. */
  asAnothers(): McpSessionLost {
    return new McpSessionLost(this.answer, this.mayRepeat, true);
  }
}
