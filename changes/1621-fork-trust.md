---
section: Added
issue: 1621
---

**A fork may run live, on what its source proves** (#1621): `app.fork({ dryRun: false })` writes for real, as a new execution on a
new thread of the source's owner. It is refused, before anything runs, wherever the record does not prove that going on from
the skipped steps is safe. Each error names the reason and where to fork from instead, and no option lifts it.

- `fork.untrusted-source`: a record in `records` without a valid seal. `agboss executions export` seals each line under the
  application's `piiSecret` (`previousPiiSecret` still vouches for older files) and says how many it sealed; without the secret
  the export is unsealed and says so. A seal is good for one application, profile, tenant and owner.
- `fork.outdated-export`: an execution in the file was erased since, or this application does not know it.
- `fork.live-after-approval`, `fork.live-after-guard`: an approval, an external task, a guardrail or a check lies before the step.
- `fork.compensated-source`: work before the step was undone, also in a child or by the execution the source was forked from.
- `fork.graph-changed`: the workflow is not provably the same up to and including the step. `result.fork.workflow.changedNodes`
  names what changed behind it.
- `fork.unended-source`: a step before the fork's can still be undone, for the source, a child of it or an execution it was forked
  from has not ended.
- `fork.unsettled-call`: a call the source sent has no known outcome.
- `fork.caller-changed`: the call's `tenant` and `execution` are not provably the source's.
- `fork.masked-source`: a value the fork would go on from is masked.
- `fork.unacknowledged-effects`: `acknowledgeNonIdempotentEffects` is not exactly the list of writes the fork can reach;
  `result.fork.effects` of a dry run is that list.
- `fork.needs-dry-run`: `overrides.mocks` on a live fork.

Every live fork leaves one row in the audit log of its source (`app.auditLogOf`, `ExecutionAuditEventKind.Forked`) with the fork's
id, its step and a pseudonym of the call's `actor` (none without `anonymisationSecret` or `piiSecret`), before its first step; the
name is on the fork's own status history, which an erasure reaches. **Changed — breaking**: a row of the log is no longer always about
a lease: `scopeKey`, `token` and `holderInstanceId` are on `LeaseAuditEventBase`, which every other kind extends. A row of a kind
this version does not know reads as `ExecutionAuditEventKind.Unrecognised` with its `recordedKind`, instead of failing the read (a store of your own reads a row with `auditEventRecordOfJson` of `@agboss/core/stores`); the
store contract has a case for it.

The tenant and execution contexts of a live fork come from the call, never from the record; a dry run falls back on the record's
only when the record is vouched for (`result.fork.isVouched`). The application's own record of an execution wins over one in
`records`. A source of another owner is `fork.source-not-found`. A record of a fork names its source (`replayOf`) and is
left out of the expected bounds of its workflow. `exportedRecordOfJson` (`@agboss/core/stores`) reads a line with its seal.

No migration: a record kept before this version has no digest of its nodes, so a live fork of it after a deploy starts at the start.
