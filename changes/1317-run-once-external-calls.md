---
section: Breaking
issue: 1317
---

**Inside `Idempotency.runOnce` no service of the framework leaves the process** (#1317): `McpServerClient.call`, every
request of an `A2AClient`, `Files.save` and `Files.read`, a `@Rag`'s `search` and every chat or decision model call are
now refused there with `IdempotencyError.ExternalCallInTransaction` before anything is sent, as `sendOnce`, embeddings and
`DecisionModel` were already. They held the database lock for as long as the other system took, and a store that repeats
`execute` repeated the call. The rule does not look at the configuration: a local file store, a SQLite index and a cached
answer are refused too, so a test finds what production would. Migration: make the call before `runOnce` and use its
result in `execute`; use `sendOnce` for a call that must happen once. `Files.fromUrl` is allowed.
