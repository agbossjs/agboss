# ADR-0041: A write is checked twice — by the source, and by a guard in the call

Status: accepted (#1459; #1453 decisions 41, 48, 57 and 146). Builds on ADR-0026 (fenced effects check the lease in the same transaction) and ADR-0027 (an intent before every outbound call).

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
2. **Hybrid guard.** Layer 1 (`agboss check`, the language layer) walks `execute()` of `idempotent` and
   `read-only` steps, `Channel.poll()`, and the public methods of `Idempotency`-owning `@Injectable` services
   through their own methods and local arrow helpers: it reports `[effect.unprotected-write]` for a writing call
   outside the `Idempotency` callback of its kind, and `[effect.read-only-reaches-write]` when a `read-only` step
   (or read-only component kind) calls a writing `@McpServer` tool, uses a non-literal tool name, or leaks
   `this.mcp`. Layer 2 is a run-time guard that holds across any closure or module the source walk cannot follow,
   for both `idempotent` and `read-only` steps.
3. **The guard is an `AsyncLocalStorage` scope stack, and a per-port proxy.** The container hands a consumer a
   service (or a port) behind a proxy that carries the statement of the token asked for: a class that serves a
   reading and a writing port is one instance, and each port sees its own statement; an `@McpServer` resolves
   `toolEffects[tool] ?? effect` per `call(tool, …)`. `pure` and unstated services get no proxy. A call checks
   two scopes: the component's (the step runner opens one around `execute` of an `idempotent` or `read-only`
   tool, action and undo) and the innermost `Idempotency` scope. The component's scope covers its own code and
   the services it calls. A call of a framework store or of the `Logger` leaves it, because that is the framework's
   work (#1759): a project's own store or logger over a client that says `writes-db` serves an `idempotent` step. The
   `execute` of `runOnce` runs inside the store and returns to the scope of the component that wrote it. A
   `FileTranscriber` or `FileRedactor` is the project's code and stays under the rule.
   The scope is left at the store's handle, whoever calls: a store that a step or its service injects itself is not
   judged either, nor is a callback it passes to that store. A step uses `Idempotency` and `Files`, not their stores.
4. **The matrix** (what an `idempotent` component may call, by scope):

   | scope                         | permits                                                                     |
   | ----------------------------- | --------------------------------------------------------------------------- |
   | none (directly in `execute`)  | `pure`, `reads`, self-fenced `writes-idempotent` (`Idempotency` / `fenced`) |
   | `runOnce` `execute`           | `pure`, `reads`, `writes-db`, leaf `writes-idempotent`                      |
   | `sendOnce` `send`             | `pure`, `reads`, `writes-external` — at most one call                       |
   | `sendOnce` `reconcile`        | `pure`, `reads`                                                             |
   | `Channel.poll`                | `pure`, `reads`                                                             |
   | `sendOnce` `isDefiniteFailure`| `pure`                                                                      |
   | `Idempotency.fenced`          | `pure`, `reads`, leaf `writes-idempotent`                                   |

   A self-fenced `writes-idempotent` service (`@Injectable({ effect: "writes-idempotent", reason, deps: [Idempotency, …] })`)
   or `@Port({ effect: "writes-idempotent", reason, fenced: true })` opens `runOnce` / `sendOnce` / `fenced` inside
   its own methods, so it is permitted in `execute()`'s body and refused inside every inner scope (and in `read-only`
   steps). `reconcile`, `poll` and `isDefiniteFailure` are enforced for every component; `read-only` steps permit
   `pure` and `reads` only; an `at-least-once` component has said that it repeats, and is not wrapped. Nested
   `runOnce`, `sendOnce` and `fenced` are refused. The framework's own services that may leave the process
   (`McpServerClient`, `A2AClient`, `Files`, a `@Rag`'s `search`, a model call) are refused in `runOnce` for every
   component and whatever they state, `reads` included: `IdempotencyError.ExternalCallInTransaction` (#1317).
5. **`Idempotency.fenced(name, fn)`** is the lightweight fence for a naturally idempotent write: it refuses to
   run inside `runOnce` or another scope, throws if the step is aborted, renews the lease (`renewNow`, which
   reads the cancel and erasure mark of ADR-0030 and ADR-0037, no new store contract) and asserts it held
   before and after `fn`. It stores nothing: a zombie's delayed `PUT` can still overwrite a newer value unless
   the target checks a version or an ETag — the boundary S9 and `describe` state.
6. **Fail closed, no text.** A refused call throws `IdempotencyError.UnprotectedWrite` (`idempotency.unprotected-write`)
   naming the component, the port, the service, the effect and the scope — never an argument or a result —
   before the service is called, so nothing was written.
7. **Observers are outside the guard.** An `@Observer` is `at-least-once` by definition (Decisions 31 and 41): each hook
   call runs outside the component and the `Idempotency` scope of the step that raised the event, so its telemetry
   or audit write is neither refused nor counted in the step's external writes. A throwing observer stays a
   non-fatal `observer.failed` warning (Decision 148).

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
- A dry run (#1620, [ADR-0046](ADR-0046-Dry-run-intercepts-writes-at-the-effect-and-idempotency-seams)) is the runtime consumer
  of the effect algebra: it answers, instead of making, every write the algebra names, and fails closed on any it cannot.
