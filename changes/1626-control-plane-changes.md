---
section: Added
issue: 1626
---

**The remote control plane's changing routes and their audit** (#1626, ADR-0047, part 3 of 4): `POST /control/v1/…` answers or
reassigns a pause and changes its deadline, cancels, stops, pauses, unpauses and steers a thread, lifts or cancels held executions,
records feedback, exports kept executions as `application/x-ndjson`, activates a build (`admin`, every tenant) and starts, reads
and cancels an erasure (`eraser`). The operator is the authenticated principal's — a body that names an `actor` or any field the
route does not take is `400`, and so is any query parameter. No route fills in what a request leaves out: a tenant is the application's to
require, a whole tenant is erased only with `wholeTenant: true`, every hold is touched only with `all: true`. Each change writes two
`control.audit` log entries under the answer's `x-request-id`, `attempted` before it runs and `outcome` after (the action, the tenant,
the principal, the ids it is about, `dryRun`, the status and the error code; never a body or a reason; an erasure's name the operator and
what is forgotten by a pseudonym). A change that cannot be audited is `503 control.audit-unavailable`, but for a thread's `stop`,
`pause` and `cancel`, which run and answer `x-agboss-audit-degraded: true`. `dryRun` says what a pause change or an interrupt would do and
writes nothing.

`app.stop` and `app.pause`, and both built-in stores, refuse a `mode` that is not an `InterruptMode` (`ValidationError.DtoInvalid`): one that
merely resembled `after-step` aborted the step in flight. `app.steer` with `unpause: true` names its actor in the status history, not the
thread's owner. `app.liftHold` and `app.cancelHeld` apply every selector given next to an id.
