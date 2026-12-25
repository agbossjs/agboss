---
section: Added
issue: 1615
---

**`agboss schedules list | pause | resume | trigger`, and `/control/v1/schedules`** (#1615): the operator's calls on the schedules from the command line, on the project's own application or on a running instance with `--remote`. Each names one tenant, and a schedule of another one is unknown; a change needs `--yes`, or `--dry-run`, which shows the schedule and whether the call would change anything. A trigger queues the run for a worker and is safe to repeat under `--idempotency-key`. Over HTTP every role reads them, an `operator` changes them, and each change is audited. An `app.enqueue` or a trigger that fails after its run was accepted is no longer reported as one that changed nothing (`execution.already-terminal`, `execution.erased`).
