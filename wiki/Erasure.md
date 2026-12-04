# Erasure

Erasing a person's data by key, behind the cancel fence, and what is reported (#1471,
[ADR-0037](ADR-0037-Erasure-is-a-two-phase-fence-on-the-tree-fence-row)). A request for erasure names a
person, not a company: one owner of a tenant, sometimes one conversation, sometimes the whole tenant.

## What an operator runs

| Command | What it does |
| --- | --- |
| `agboss erase tenant --tenant <id> --dry-run` | what the selector reaches; no job, no block |
| `agboss erase owner --tenant <id> --owner <id> --confirm owner:<tenant>/<id>` | erases the threads that owner holds and everything under them |
| `agboss erase thread --tenant <id> --thread <id> --confirm thread:<tenant>/<id>` | erases one thread |
| `agboss erase status <jobId>` | where a request is: the final report, or its progress |
| `agboss erase cancel <jobId> --yes` | calls off a request still in phase 1 |

An erasure needs `--dry-run` or its selector confirmed (`--confirm <selector>`, or `--yes`): nothing is asked of a
pipe (`usage.confirmation-required`, exit 2). `app.eraseData(selection, options)`, `app.erasureStatus(jobId)` and
`app.cancelErasure(jobId)` are the same operations in code.

## The two phases

1. **Block, cancel, drain.** The request is a durable job (`agboss_erasure_jobs`) and holds a block that refuses
   every new start, resume, A2A and MCP request for its keys. Every live tree of the scope gets the cancel mark and
   its undo drains within `undoDrainTimeout` (default 30 s). An undo that does not drain fails the request closed
   (`erase.blocked-by-undo`, exit 4: the block stays, nothing was erased); `--abandon-undo` goes on and reports
   the trees whose undo was left.
2. **`erased_at`, then the data maps.** Each tree's fence row gets the irreversible `erased_at`: from then on no
   instance writes anything for the tree (`ExecutionError.Erased`). Then every store executes its data map: rows
   deleted by their indexed key; fenced effects and outbound calls keep their key and mark and lose their payload, so
   a replayed business key is never charged twice (`EffectErasedError`, `idempotency.erased`).

A crash is finished by the recovery sweep on any instance, and a retry returns the same single report. After a
request completes, a repeated `eraseData` for the same selector opens a new job (a re-registered person can be
erased again); an owner nobody knows is a report of zeros.

## Calling a request off

While a request is in phase 1 (`blocked`), `app.cancelErasure(jobId)` / `agboss erase cancel <jobId>` atomically
marks it `cancelled` and releases its block; the trees it already cancelled stay cancelled. Phase 2 (`erasing`) and a
completed request are refused (`erasure.cannot-cancel`, exit 4): `erased_at` cannot be undone. An unknown id is
`erasure.unknown-job` (exit 3).

## The report

What was erased, tombstoned and cleared by store; what was kept and why (cost-ledger amounts, lease rows with opaque
ids and marks); the trees no key reaches (`trees.notSelected`: only a tenant erasure reaches them); the unfinished
undos; and what is out of reach — the tracing backend, logs, backups, in-flight object-storage uploads and the eval
cases in git (counted, at most 100 ids sampled). An owner's erasure says that identities recorded as actors in other
owners' executions are not selected by an owner: an actor has a selector of its own.

## Who answered: `ApprovalRecord.by`

A decision names no person: for a delegate pause `by` is `"an approver"` (the thread's owner for an owner's pause, the
channel's name for a decision a channel made at once). The actor's id lives only in the pause's own records.
