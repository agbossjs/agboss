---
section: Fixed
issue: 1619
---

**A peer that acts and then refuses no longer leads to a second charge** (#1619, #1843): an A2A send
whose answer was a 4xx other than 408 and 429 was recorded as a definite failure, so a later attempt
sent it again without asking. Now a call certainly did nothing only when it never left (a header that
failed; over Node's own `fetch`, no connection: DNS, a refused connection, a failed TLS handshake), when
the server could not read it (`-32700`, or `-32600`, under a null id), or when the listener of a peer
known as an AGBoss application refused it. Every other answer is of unknown outcome, `-32601`, `-32602`,
`-32004`, `-32005` and a REST `INVALID_PARAMS` too, since servers on the official SDKs answer them after
the work: the intent stays `Pending`, an AGBoss agent is sent the same `messageId`, a foreign one nothing
(`OutboundCallError.Unreconciled`). A definite failure of a resend no longer ends an intent whose earlier
attempt is unknown (`reason: "earlier-attempt.unknown"`). `A2AError.Protocol` and `McpError.Unavailable`
say a proof with `isNotExecuted: true`, to be used in `Idempotency.sendOnce({ isDefiniteFailure })`; a
custom A2A `fetcher` says it with `new A2AError.Unavailable({ sent: false })`. A model reads of a failed
call that it may have been carried out, never that nothing was sent.
