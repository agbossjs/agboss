# ADR-0041: A write is checked twice — by the source, and by a guard in the call

Status: accepted (#1459; #1453 decisions 41, 48 and 57). Builds on ADR-0026 (fenced effects check the lease in the same transaction) and ADR-0027 (an intent before every outbound call).

## Context

P2 and P3 — one effect, one charge per business key — hold for effects that go through `Idempotency.runOnce`
and `sendOnce`. A tool or an action that writes any other way runs again when its step is taken over, and
`agboss check` could not tell a protected effect from an unprotected one. Two mechanisms were open (decisions
48 and 57): a static check alone — it sees that `Idempotency` is reached, not that every write goes through it,
and it is blind across a closure or a module — or a run-time check alone — it finds the write only on the run
that makes it.

Two holes in the algebra made it worse. `writes-external` inside `runOnce` holds a database lock across network
I/O and is run again when the store retries the transaction (MongoDB's driver retries a transient error), so
one external call became two. And a service with two roles — a lookup the recovery of a call reads, a write the
call makes — had one statement for both.

## Decision

1. **The statement is made once, on what holds the client.** `effect` is `"pure" | "reads" | "writes-idempotent"
   | "writes-db" | "writes-external"` on a service, an abstract `@Port`, an `InjectionToken`, an `@McpServer`
   (with per-tool overrides) and an `@A2AAgent`; `writes-idempotent` carries a `reason`. `agboss check` takes it
   on trust; every tool and action above it is checked against it (`[effect.*]`). A service that says it reads
   and writes is not caught: the guarantee is relative to what services say.
2. **Hybrid guard.** Layer 1 (`agboss check`, the language layer) walks the class from `execute()` through its
   own methods and local arrow helpers and reports `[effect.unprotected-write]` only for a writing field call
   that no `Idempotency` callback of its kind encloses. Layer 2 is a run-time guard that holds across any
   closure or module the source walk cannot follow.
3. **The guard is an `AsyncLocalStorage` scope stack, and a per-port proxy.** The container hands a consumer a
   service (or a port) behind a proxy that carries the statement of the token asked for: a class that serves a
   reading and a writing port is one instance, and each port sees its own statement. `pure` and unstated services
   get no proxy. A call checks two scopes: the component's (the step runner opens one around `execute` of an
   `idempotent` tool, action and undo) and the innermost `Idempotency` scope.
4. **The matrix** (what an `idempotent` component may call, by scope):

   | scope                         | permits                                                    |
   | ----------------------------- | ---------------------------------------------------------- |
   | none (directly in `execute`)  | `pure`, `reads`                                            |
   | `runOnce` `execute`           | `pure`, `reads`, `writes-db`, `writes-idempotent`          |
   | `sendOnce` `send`             | `pure`, `reads`, `writes-external` — at most one call      |
   | `sendOnce` `reconcile`        | `pure`, `reads`                                            |
   | `sendOnce` `isDefiniteFailure`| `pure`                                                     |
   | `Idempotency.fenced`          | `pure`, `reads`, `writes-idempotent`                       |

   `reconcile` and `isDefiniteFailure` are enforced for every component; the rest only for `idempotent` ones:
   an `at-least-once` component has said that it repeats, and is not wrapped. Nested `runOnce`, `sendOnce` and
   `fenced` are refused.
5. **`Idempotency.fenced(name, fn)`** is the lightweight fence for a naturally idempotent write: it refuses to
   run inside `runOnce` or another scope, throws if the step is aborted, renews the lease (`renewNow`, which
   reads the cancel and erasure mark of ADR-0030 and ADR-0037, no new store contract) and asserts it held
   before and after `fn`. It stores nothing: a zombie's delayed `PUT` can still overwrite a newer value unless
   the target checks a version or an ETag — the boundary S9 and `describe` state.
6. **Fail closed, no text.** A refused call throws `IdempotencyError.UnprotectedWrite` (`idempotency.unprotected-write`)
   naming the component, the port, the service, the effect and the scope — never an argument or a result —
   before the service is called, so nothing was written.

## Consequences

- The guard adds no store call and no model call; its cost is one `AsyncLocalStorage` read per call of a
  statement-carrying service.
- An implementation that says less than a port it serves is `[effect.port-incompatible]`; the guard uses the
  port's statement, not the class's.
- A component that must repeat declares `at-least-once` with a reason and is not guarded; `describe` shows the
  reason.
- Unit runners (`testAgent`, `testUnit`/`mockService`, #995, #996) wire the same guard in wave 1b; `testWith`
  and production have it from this change.
- The guard is proved by tests that move a write out of its callback, call an external service inside `runOnce`
  or twice in one `send`, and by a sabotage that switches the guard off and must fail them (#1457).
