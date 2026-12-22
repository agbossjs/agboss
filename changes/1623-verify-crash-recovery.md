---
section: Added
issue: 1623
---

**`verifyCrashRecovery`: one call proves your workflow's `Idempotency` seams across a crash and a takeover** (#1623). It
runs in `@agboss/core/testing`, in process, at `$0`, on the virtual clock.

A clean run discovers every `runOnce` and `sendOnce` the execution reaches. Zero seams fail closed with
`[chaos.no-idempotency-seams]`. Then a fresh run of two instances holds `apps[0]` at each seam, once per phase:

- a `runOnce` after its effect committed;
- a `sendOnce` after its intent, and after `send` before its completion.

Each run then freezes the primary's lease, lets `apps[1]` take the tree over and end it, thaws the primary and settles its
refusal before anything is read. It checks that:

- every effect happened once: `execute`, `send` under a lookup recovery, and `recordSideEffect` keys;
- no undo ran twice;
- the takeover took a newer token and the zombie was fenced;
- the tree finished with the clean run's `{ status, finish, output }`, read from `onExecutionEnd`.

A broken invariant throws `CrashRecoveryViolationError`, naming the seam and the phase. The report
(`CrashRecoveryReport`) is plain JSON, and `CHAOS_ENV_VARIABLE` is `AGBOSS_CHAOS`.
