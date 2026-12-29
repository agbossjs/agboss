---
section: Fixed
issue: 1609
---

**A remote MCP server that drops its session is connected to again** (#1609): after a restart or an idle timeout of the server every later call failed until the application restarted. The next call now opens a new session and checks the contract again; a 404 to one caller of another identity (`getHeaders()`) leaves the session to the others. The call that met the 404 is repeated only when it names its `callId` and is signed for an AGBoss application. No migration.

**MCP calls to a peer that trusts the signed tenant work** (#1609): with `propagateTenant` on both sides every call was refused with 404 `mcp.session-not-found`, for the listener ties a session to its caller's tenant and the client had one session for all. Once such a peer refuses a call for its tenant, the client keeps a session per tenant: at most 100 per server, each ended after five minutes with no call. A peer that does not trust the tenant still gets one session. No migration.

**An MCP tool's own `timeout` bounds its call** (#1609): the MCP SDK cut every call at 60 seconds, whatever the tool declared. Every page of the server's `tools/list` is read too, not the first alone: at most 1000 pages and 10,000 tools (`McpError.Contract` past them), the handshake and the list within two minutes (`McpError.Unavailable`). No migration.

**A2A follow-ups are answered once their pause took the answer** (#1609): `returnImmediately` waited for the run's next rest, a stream sent nothing until then, and on an ingress instance the answered task still showed `INPUT_REQUIRED`, so `A2AClient.reply()` returned "input required". The task is now `WORKING` and the run goes on by itself. A tree cancelled after the answer was recorded and before a step took it no longer refuses the follow-up with `-32004`: read the task, it is `CANCELED`. The fault scenario 18d checks this.

**An A2A run report names the tokens spent** (#1609), so the caller's token budget is charged with them. No migration.

**A deduplicated MCP call refused before any step ran may be made again** (#1609): a refusal for its budget or a stopping instance was replayed for the whole retention. A call that failed once a step ran is still replayed. No migration.

**The live inspector survives a stream that fails** (#1609): an unrecognised error, or a request address it could not read, ended the process. An address it cannot read is answered 400; another failure 500, or its connection closed once the answer had begun. No migration.
