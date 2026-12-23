---
section: Added
issue: 1626
---

**The remote control plane's changing routes and their audit** (#1626, ADR-0047, part 3 of 4): `POST /control/v1/…` answers or
reassigns a pause and changes its deadline, cancels, stops, pauses, unpauses and steers a thread, lifts or cancels held executions,
records feedback, exports kept executions as `application/x-ndjson`, activates a build (`admin`, every tenant) and starts, reads
and cancels an erasure (`eraser`). The operator is the authenticated principal's — a body that names an `actor` or any field the
route does not take is `400`. Each change leaves one `control.audit` log entry (the action, the status, the tenant, the principal and
the request id, which the answer carries as `x-request-id`; never a body, a reason or a selection; an erasure's entry never names the
actor). `dryRun` says what a pause change or an interrupt would do and writes nothing.
