import { DATABASE_CODES } from "./cli-codes-db.js";
import { FORK_CODES } from "./cli-codes-fork.js";
import type { CliCode } from "./cli-codes.js";
import { OUTBOUND_CALL_CODES } from "./cli-codes-outbound-calls.js";
import { codesOf, REMOTE_CODES } from "./cli-codes-remote.js";
import { SCHEDULE_CODES } from "./cli-codes-schedules.js";

/** The failures of the operator commands (#1624): `agboss pauses`, `schedules`, `threads`, `executions`, `health`, `doctor` and `db`. */
export const OPERATOR_CODES: readonly CliCode[] = [
  ...OUTBOUND_CALL_CODES,
  ...SCHEDULE_CODES,
  ...FORK_CODES,
  ...codesOf("usage", [
    ["thread.unknown", "the tenant has no thread of this id", "check the thread id and --tenant"],
    [
      "thread.permission-denied",
      "the thread belongs to another owner",
      "pass --owner <ownerId>, or --any-owner with --actor <id> as an audited operator",
    ],
    [
      "pause.target-incompatible",
      "the target or channel named is not one the pause can move to",
      "agboss describe lists the targets and channels; only a target the pause's own escalates to takes it",
    ],
  ]),
  ...codesOf("conflict", [
    [
      "pause.closed",
      "the pause is not open: answered, cancelled, expired or reassigned",
      "agboss pauses list shows the open pauses",
    ],
    [
      "pause.escalation-limit-exceeded",
      "the pause's chain holds as many reassignments or deadline changes as its target allows",
    ],
    [
      "pause.update-contended",
      "other writers changed the pause 8 times in a row: nothing changed",
      "retry: it is safe",
    ],
    ["pause.not-paused", "the thread is not frozen from outside (agboss threads pause)"],
    [
      "pause.externally-paused",
      "the thread is frozen by an operator: agboss threads unpause first",
    ],
    ["thread.already-terminal", "the thread's execution ended, or is being cancelled or stopped"],
    [
      "thread.cancel-failed",
      "the cancel's undo failed: the other undos ran, the execution is not cancelled",
    ],
    [
      "thread.refused",
      "the thread cannot be stopped: it ended, is held or erased, or an erasure blocks it",
    ],
    ["execution.held", "the framework holds the execution: agboss holds lift or cancel decides"],
    ["erasure.in-progress", "an erasure blocks the thread, its owner or its tenant"],
    [
      "health.unhealthy",
      "the application is unhealthy (or degraded with --fail-on-degraded): see the components",
    ],
    ["doctor.unhealthy", "a check of agboss doctor failed: each finding says what to do"],
    [
      "store.unreachable",
      "the database cannot be reached",
      "check its settings and that it is up; agboss doctor says which",
    ],
    [
      "store.live-leases",
      "a step that stops the readers is pending and execution leases are live",
      "wait about 30 s and try again; if they stay live, stop the instances; pass --allow-live-leases only when none runs",
    ],
    [
      "store.live-instances",
      "a step that stops the readers is pending and instances are live",
      "stop the instances, or pass --allow-live-leases",
    ],
  ]),
  ...DATABASE_CODES,
  ...REMOTE_CODES,
];
