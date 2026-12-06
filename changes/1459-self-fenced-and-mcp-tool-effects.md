---
section: Changed
issue: 1459
---

**Self-fenced `writes-idempotent` facades and static/runtime `toolEffects` on `@McpServer`** (#1459, Decision 146): a `@Injectable({ effect: "writes-idempotent", reason, deps: [Idempotency, …] })` or `@Port({ effect: "writes-idempotent", reason, fenced: true })` (`[effect.invalid]` without `writes-idempotent`; `[effect.port-incompatible]` if a bound implementer does not reach `Idempotency`) may now be called directly in an `idempotent` step's body without nesting `Idempotency` scopes, while `agboss check` walks the service's own public methods so its writes stay inside `runOnce`, `sendOnce` or `fenced`. An all-reads `@McpServer` (`toolEffects` covering every declared tool as `"reads"`) no longer counts as writing, a mixed `@McpServer` on a `read-only` step is checked per literal `call("<tool>", …)` in `agboss check` (failing closed on writing tools, computed names or leaked `this.mcp`), and the run-time effect guard now enforces `read-only` steps as well as `idempotent` ones.
