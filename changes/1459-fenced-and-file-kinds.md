---
section: Changed
issue: 1459
---

**An idempotent step is protected by the fenced-effect store only against its own database** (#1459, Decision 89): `[effect.idempotent-unprotected]` now also fires for an `idempotent` tool or action that reaches `FencedEffectRepository` together with a service, MCP server or A2A agent that says `writes-external` — a call that leaves the system needs `Idempotency.sendOnce` or a mesh AGBoss peer. `agboss check` reads a project's `extends FileRedactor` / `extends FileTranscriber` as read-only by kind (`[effect.ambient-io]`, `[effect.read-only-kind]`) and no longer asks them to state an `effect`. The effect guard has its own mutation shard (`effect-guard`).
