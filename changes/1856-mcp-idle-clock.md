---
section: Fixed
issue: 1856
---

**An MCP session with a call at work is not idle** (#1856): `mcpHttpListener` starts a session's idle clock (`sessionIdleTimeout`)
once its last request is closed and its last tool call is done. It started with the last request alone, so a run whose client
had hung up was cancelled when the clock ran out.
