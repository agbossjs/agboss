import type { CliCode } from "./cli-codes.js";
import type { CliErrorKind } from "./errors.js";

const of = (
  kind: CliErrorKind,
  rows: readonly (readonly [string, string, string?])[],
): readonly CliCode[] =>
  rows.map(([code, means, fix]) => ({ code, kind, means, ...(fix === undefined ? {} : { fix }) }));

/** The failures of the operator commands (#1624): `agboss pauses`, `threads`, `executions`, `health`, `doctor` and `db`. */
export const OPERATOR_CODES: readonly CliCode[] = [
  ...of("usage", [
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
  ...of("conflict", [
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
      "stop the instances, or pass --allow-live-leases",
    ],
    [
      "store.live-instances",
      "a step that stops the readers is pending and instances are live",
      "stop the instances, or pass --allow-live-leases",
    ],
  ]),
  ...of("compatibility", [
    [
      "db.migration-pending",
      "the database is behind this build: a migration is pending",
      "agboss db migrate, or agboss db check --online-only when every pending step may run beside the previous build",
    ],
    [
      "db.stop-required",
      "a pending migration step needs the instances stopped (--online-only refuses it)",
      "stop the instances, then agboss db migrate",
    ],
    [
      "db.schema-missing",
      "the database is not there, or its schema is not one this command may read; a read-only server neither creates nor migrates one",
      "agboss db status says what it is at; the application's own start or agboss db migrate brings it to this build's schema",
    ],
    [
      "db.schema-too-new",
      "a newer build migrated the database: deploy that build, a migration is not rolled back",
    ],
    [
      "db.deployment-unsupported",
      "the store cannot be used as it is deployed: its server is of a kind or version agboss does not support, or this process may not read the database file or write to its folder",
      "the message names the cause; give the user of the process access, or run the command as the application's user",
    ],
    [
      "db.schema-incompatible",
      "the database's schema is not one this build can migrate",
      "recreate or restore it",
    ],
    [
      "db.migration-incomplete",
      "a migration stopped half way",
      "agboss db migrate finishes it where the driver can, else repair it by hand",
    ],
  ]),
];
