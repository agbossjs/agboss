import { AGBossError, ExecutionError } from "@agboss/core";
import { leftByChange } from "@agboss/core/internal";
import { CliError, usageError } from "../cli/errors.js";

/**
 * What an operator command says of a refusal of the application (#1624): a call the caller got wrong is a usage
 * error (exit 2), a state the thread or pause is in is a conflict (exit 4), nothing changed either way (but for a cancel
 * whose undo failed: the other undos ran). Keyed by
 * the code of the application's error; one the table does not know passes as it is (an internal error, exit 1).
 */

type Refusal = (message: string) => CliError;

const usage = (code: string, advice?: { readonly hint: string }): Refusal => {
  return (message) => usageError("operator", code, message, advice);
};
const conflict =
  (code: string, advice?: { readonly hint: string }, note = ""): Refusal =>
  (message) =>
    new CliError("conflict", code, `${message}${note}`, advice);

const REFUSALS: ReadonlyMap<string, Refusal> = new Map<string, Refusal>([
  ["validation.dto-invalid", usage("usage.option-value")],
  ["validation.tenant-required", usage("run.tenant-required", { hint: "pass --tenant <id>" })],
  ["execution.invalid-thread-id", usage("usage.option-value")],
  [
    "execution.unknown-thread",
    usage("thread.unknown", { hint: "check the thread id and --tenant" }),
  ],
  [
    "execution.thread-owner-mismatch",
    usage("thread.permission-denied", {
      hint: "pass --owner <ownerId>, or --any-owner with --actor <id> as an audited operator",
    }),
  ],
  ["pause.unknown-pause", usage("run.pause-unknown", { hint: "check the pause id and --tenant" })],
  ["pause.permission-denied", usage("run.pause-permission-denied")],
  ["pause.wrong-respondent", usage("run.pause-permission-denied")],
  ["pause.incompatible-target", usage("pause.target-incompatible")],
  ["pause.invalid-timeout", usage("usage.option-value")],
  ["pause.closed", conflict("pause.closed")],
  ["pause.escalation-limit-exceeded", conflict("pause.escalation-limit-exceeded")],
  ["pause.update-contended", conflict("pause.update-contended")],
  ["pause.not-paused", conflict("pause.not-paused")],
  ["execution.already-terminal", conflict("thread.already-terminal")],
  ["execution.held", conflict("execution.held")],
  ["execution.externally-paused", conflict("pause.externally-paused")],
  ["execution.erasure-in-progress", conflict("erasure.in-progress")],
  ["execution.erased", conflict("thread.refused")],
  // no judge is certified for what was asked: the exit code of a judge that may not score
  [
    "reflection.judge-refused",
    (message) =>
      new CliError("eval-blocked", "reflection.judge-refused", message, {
        hint: "name the judge in Reflection.periodic({ judges }) with the certificate of its calibration",
      }),
  ],
  ["reflection.score-key-in-use", conflict("reflection.score-key-in-use")],
  ["experiment.invalid", conflict("experiment.invalid")],
  ["experiment.invalid-weights", conflict("experiment.invalid-weights")],
  ["experiment.too-many-variants", conflict("experiment.too-many-variants")],
  ["experiment.not-found", conflict("experiment.not-found")],
  ["experiment.state", conflict("experiment.state")],
  ["experiment.conflict", conflict("experiment.conflict")],
  ["experiment.not-monitored", conflict("experiment.not-monitored")],
  ["experiment.no-instance", conflict("experiment.no-instance")],
  [
    "history.not-configured",
    usage("history.not-configured", {
      hint: "set retention.executionRecords, and a historyTtl other than Ttl.None",
    }),
  ],
]);

/** In the message, not only in the hint: a terminal shows no hint. */
const NOT_PENDING_NOTE = " — if you sent this before, the settlement may be your own";

/**
 * What only `agboss executions settle-outbound` is refused with (#1843). A step's own outbound call throws the same errors,
 * so from any other command they say nothing of the change that was asked for.
 */
const SETTLE_REFUSALS: ReadonlyMap<string, Refusal> = new Map<string, Refusal>([
  [
    "outbound-call.not-found",
    usage("outbound-call.unknown", { hint: "check the call's id and --tenant" }),
  ],
  [
    "outbound-call.not-pending",
    conflict(
      "outbound-call.not-pending",
      {
        hint: "if you sent this before, the settlement may be your own: agboss executions audit <executionId> shows when the call was settled and as what, agboss executions outbound <executionId> how it ended",
      },
      NOT_PENDING_NOTE,
    ),
  ],
  ["outbound-call.in-flight", conflict("outbound-call.in-flight")],
  ["outbound-call.payload-too-large", usage("usage.option-value")],
]);

/** What only `agboss schedules` is refused with (#1615): a step may meet a taken key of its own. */
const SCHEDULE_REFUSALS: ReadonlyMap<string, Refusal> = new Map<string, Refusal>([
  [
    "schedule.unknown",
    usage("schedule.unknown", {
      hint: "agboss schedules list --all-tenants names them with their tenants; pass --tenant <id>",
    }),
  ],
  ["schedule.tenant-erased", conflict("schedule.tenant-erased")],
  ["schedule.disabled", conflict("schedule.disabled")],
  ["schedule.not-declared", conflict("schedule.not-declared")],
  ["schedule.reason-not-maskable", conflict("schedule.reason-not-maskable")],
  ["idempotency.key-conflict", conflict("schedule.key-taken")],
  [
    "idempotency.secret-key-missing",
    usage("schedule.key-unsupported", { hint: "set idempotencySecret in @DatabaseStorage" }),
  ],
]);

/** The command that words some refusals its own way. */
export type RefusedCommand = "stop" | "settle" | "cancel" | "schedules";

/** What only the one command is told: a step that an answer or an unpause woke fails its undo too, and nobody asked for a cancel. */
const OWN_REFUSALS: Readonly<Partial<Record<RefusedCommand, ReadonlyMap<string, Refusal>>>> = {
  settle: SETTLE_REFUSALS,
  schedules: SCHEDULE_REFUSALS,
  cancel: new Map([["execution.compensation-failed", conflict("thread.cancel-failed")]]),
};

/** What `agboss threads stop` calls every conflict of the thread's state. */
const AS_REFUSED: ReadonlySet<string> = new Set([
  "thread.already-terminal",
  "execution.held",
  "erasure.in-progress",
]);

/** The refusals of `app.steer` that say the thread takes no directive: a conflict, nothing written. */
export const STEER_REFUSALS: ReadonlySet<string> = new Set([
  "execution.already-terminal",
  "execution.held",
  "execution.erased",
  "execution.thread-owner-mismatch",
  "execution.unknown-thread",
  "execution.invalid-thread-id",
  "execution.erasure-in-progress",
]);

/** The CLI's own error for the application's refusal `code`, as a local or a remote call met it; `undefined` when the table does not know it. */
export function operatorErrorByCode(
  code: string,
  message: string,
  command?: RefusedCommand,
): CliError | undefined {
  const own = command === undefined ? undefined : OWN_REFUSALS[command]?.get(code);
  const refusal = own ?? REFUSALS.get(code);
  if (refusal === undefined) return undefined;
  const mapped = refusal(message);
  return command === "stop" && AS_REFUSED.has(mapped.code)
    ? new CliError("conflict", "thread.refused", message)
    : mapped;
}

/**
 * Whether `error` came once the change had begun, so it refuses nothing: the answer is recorded, the thread is unpaused, and a
 * step they woke threw it. A cancel whose undo failed is told by its own code: that error always comes late.
 */
export const cameLate = (error: unknown, command?: RefusedCommand): boolean =>
  leftByChange(error) &&
  !(command === "cancel" && error instanceof ExecutionError.CompensationFailed);

/** The CLI's own error for a refusal of the application; the error itself when it is none the table knows, or came late. */
export function operatorErrorOf(error: unknown, command?: RefusedCommand): unknown {
  // what is not the application's (a CliError, a plain error, a text) passes as it is, whatever it carries
  if (!(error instanceof AGBossError) || cameLate(error, command)) return error;
  return operatorErrorByCode(error.code, error.message, command) ?? error;
}
