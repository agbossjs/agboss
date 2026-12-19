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
  ]),
];
