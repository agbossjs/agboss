---
section: Breaking
issue: 1317
---

**Inside `Idempotency.runOnce` no service of the framework leaves the process** (#1317). Inside `runOnce` only the effect's own write and reads of the same database belong to the transaction. A call that leaves the
process, counts a spend, or starts or moves an execution is refused there with `IdempotencyError.ExternalCallInTransaction`
(`idempotency.external-call-in-transaction`) on every store, before anything is sent or changed, and whatever is configured.
Make it before or after `runOnce`.
New under this rule are `McpServerClient.call`, every request of an `A2AClient`, `Files.save` and `Files.read`, a `@Rag`'s
`search` and every chat or decision model call; `sendOnce`, embeddings and `DecisionModel` were refused already, and the calls
of the application follow with #1894. They held the database lock for as long as the other system took, and a store that repeats
`execute` repeated the call. "Whatever is configured" means: a local file store, a SQLite index and a cached
answer are refused too, so a test finds what production would. Migration: make the call before `runOnce` and use its
result in `execute`; use `sendOnce` for a call that must happen once. `Files.fromUrl` is allowed.
