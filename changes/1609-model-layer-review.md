---
section: Fixed
issue: 1609
---

**The model layer after its review** (#1609). No migration.
A Bedrock model with a `fallback` lost its own thinking blocks in a tool loop: each block now names the dialect that
wrote it, and is sent back to that dialect alone. The tokens-per-minute limit read 0 tokens from `Converse`,
`ConverseStream` and Bedrock's embeddings, so it never held: it counts them, cache reads and writes in. Two documents
of one name failed a Bedrock request: a repeated name gets a number, the same one in every later request. AWS keys the
service refuses (`UnrecognizedClientException`, `InvalidSignatureException`, `ExpiredTokenException`) go to the
`fallback` and count in the breaker; expired keys that are renewed do not count, and `AccessDeniedException` is still a
refusal of the request. PII policies no longer rewrite signed or encrypted thinking on its way back to the model, which
its provider refused; in a run paused on 0.1.3, which revealed values there, each known one goes out as its token again.
Traces and logs mask it as before. A streamed call goes down the whole fallback chain, not to its
first provider only, retracting the text a failed one had told and recording what each spent.
`CacheRetention.OneHour` works on Bedrock (`cachePoint.ttl: "1h"`), its writes priced by `cacheWrite1hPerMillion`.
