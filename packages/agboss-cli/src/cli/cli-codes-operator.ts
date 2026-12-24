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
  ...of("usage", [
    [
      "remote.url-invalid",
      "--remote is not an http(s) URL, or holds a credential, a query or a fragment",
      "agboss health --remote https://agents.acme.internal; the token goes by --token-env, --token-file or --token-stdin",
    ],
    [
      "remote.insecure-url",
      "--remote is plain http to a host that is not this machine: the token would travel in the clear",
      "use https, or --allow-insecure-http on a private network",
    ],
    [
      "remote.local-option-unsupported",
      "--profile, --application or --ephemeral boot a local application: a remote call has none",
      "drop it, or drop --remote",
    ],
    [
      "remote.token-missing",
      "no bearer token for the control plane",
      "set AGBOSS_REMOTE_TOKEN (or the variable --token-env names), or pass --token-file or --token-stdin",
    ],
    [
      "remote.token-ambiguous",
      "more than one of --token-env, --token-file and --token-stdin was given",
    ],
    ["remote.token-invalid", "the token is not a bearer token: printable characters, no spaces"],
    [
      "remote.token-file-unsafe",
      "--token-file is not a regular file, or others than its owner can read it",
      "chmod 600 the file",
    ],
    [
      "remote.unauthenticated",
      "the control plane did not accept the token",
      "check AGBOSS_REMOTE_TOKEN: it may have expired or be for another instance",
    ],
    [
      "remote.forbidden",
      "the token's role or tenants do not reach what was asked",
      "ask for a token whose roles and tenants do",
    ],
    [
      "control.capability-forbidden",
      "the token's role lacks what the call needs (a pause's id needs operator or admin)",
    ],
    [
      "control.actor-mismatch",
      "--actor is not the identity of the token: remotely the actor is always the token's",
    ],
    [
      "remote.owner-unsupported",
      "--owner is not taken remotely: a pause is changed as the operator the token names",
      "drop --owner",
    ],
    [
      "remote.command-unsupported",
      "the command is not on a remote control plane yet and a remote is named (AGBOSS_REMOTE_URL)",
      "unset AGBOSS_REMOTE_URL to run it on this project's application",
    ],
    ["remote.request-invalid", "the control plane found the request not valid"],
  ]),
  ...of("conflict", [
    [
      "remote.rate-limited",
      "the control plane's rate limit for this token is spent",
      "retry after a moment",
    ],
    ["remote.refused", "the control plane refused the request: details.code names why"],
  ]),
  ...of("internal", [
    [
      "remote.unreachable",
      "the control plane could not be reached",
      "check --remote and the network (a port-forward, a VPN)",
    ],
    [
      "remote.answer-too-large",
      "the control plane's answer was over the bound or did not arrive in time",
    ],
    ["remote.server-error", "the control plane failed to answer: its own logs say why"],
    [
      "remote.audit-unavailable",
      "the control plane could not write the audit entry of the change, so nothing was changed",
      "see to the instance's Logger; threads stop, pause and cancel run without it",
    ],
  ]),
  ...of("outcome-unknown", [
    [
      "remote.outcome-unknown",
      "a change was sent to the control plane and its answer was lost: it may have run, and it is not retried",
      "read the state with the nextCommand first: steering and feedback are recorded again when asked twice",
    ],
  ]),
];
