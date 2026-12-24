---
section: Fixed
issue: 1619
---

**A peer that acts and then answers 401 no longer leads to a second charge** (#1619): an A2A send whose
answer was a 4xx other than 408 and 429 was recorded as a definite failure, so a later attempt sent it
again without asking. Now only a rejection the protocol itself defines (a JSON-RPC `-32700`, `-32600`,
`-32601`, `-32602`, `-32004`, `-32005` of this request, or its HTTP+JSON form, under a 200, 400, 404,
405, 413, 415 or 422 and before a stream has begun) or a request that never left is a failure; a bare
401, 403, 404 or 409, a gateway's page and every 5xx are of unknown outcome: the intent stays
`Pending`, an AGBoss agent is sent the same `messageId`, a foreign one nothing
(`OutboundCallError.Unreconciled`). `A2AError.Protocol` and `McpError.Unavailable` say it with
`isNotExecuted: true`, to be used in `Idempotency.sendOnce({ isDefiniteFailure })`; a model reads of a
failed MCP call that it may have run, never the answer's text. Changed with it: `A2AError.CallerRejected`,
`-32001`, `-32008` and `-32009` no longer mark a send as failed.
