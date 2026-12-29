import { AGBossError } from "./errors.js";

/**
 * What an error says of a change it came out of (#1626): whether it was thrown once the change had begun. Its class cannot say
 * so — `ValidationError.DtoInvalid` refuses a decision before anything is written, and may as well come from a step the
 * recorded answer woke — so the calls that write and then go on mark what they throw after the write. Read by whoever
 * tells a caller that nothing was changed.
 */
const left = new WeakSet<object>();

/** `error`, marked as thrown once a change had begun; a throw that is no object cannot be marked. */
export function duringChange<TError>(error: TError): TError {
  if (typeof error === "object" && error !== null) left.add(error);
  return error;
}

/** What `work` answers; what it throws is marked: the change it is part of had begun. */
export async function withinChange<TResult>(work: () => Promise<TResult>): Promise<TResult> {
  try {
    return await work();
  } catch (error) {
    throw duringChange(error);
  }
}

/** Whether `error` was thrown once a change had begun. */
export const leftByChange = (error: unknown): boolean =>
  typeof error === "object" && error !== null && left.has(error);

/**
 * The codes the application's changing calls raise before they write anything, so a client may be told that nothing was
 * changed. A list, not a rule: an error nobody put here may have come after a write. The calls that go on after their write
 * mark what they throw then (`duringChange`), so a listed code that comes late is not taken for a refusal.
 */
const RAISED_BEFORE_A_WRITE: ReadonlySet<string> = new Set([
  "app.stopping",
  "build.store-unavailable",
  "erasure.abandon-not-kept",
  "erasure.actor-key-mismatch",
  "erasure.actor-key-missing",
  "erasure.blocked-by-open-pauses",
  "erasure.cannot-cancel",
  "erasure.no-anonymisation-key",
  "erasure.refused",
  "erasure.unknown-job",
  "execution.already-terminal",
  "execution.erased",
  "execution.erasure-in-progress",
  "execution.externally-paused",
  "execution.held",
  "execution.incompatible-resume",
  "execution.invalid-thread-id",
  "execution.role-forbidden",
  "execution.thread-owner-mismatch",
  "execution.unknown-execution",
  "execution.unknown-thread",
  "experiment.conflict",
  "experiment.invalid",
  "experiment.invalid-weights",
  "experiment.not-found",
  "experiment.not-monitored",
  "experiment.state",
  "experiment.too-many-variants",
  "history.not-configured",
  "hold.invalid-argument",
  "idempotency.invalid-key",
  "idempotency.key-conflict",
  "idempotency.secret-key-missing",
  "outbound-call.in-flight",
  "outbound-call.not-found",
  "outbound-call.not-pending",
  "outbound-call.payload-too-large",
  "pause.channel-interpreter-missing",
  "pause.closed",
  "pause.escalation-limit-exceeded",
  "pause.incompatible-target",
  "pause.invalid-timeout",
  "pause.not-paused",
  "pause.own-execution",
  "pause.permission-denied",
  "pause.uninterpretable-reply",
  "pause.unknown-pause",
  "pause.update-contended",
  "pause.working-calendar",
  "pause.wrong-respondent",
  "reflection.judge-refused",
  "reflection.score-key-in-use",
  "schedule.disabled",
  "schedule.not-declared",
  "schedule.reason-not-maskable",
  "schedule.tenant-erased",
  "schedule.unknown",
  "validation.dto-invalid",
  "validation.tenant-required",
]);

/** Whether `error` is a refusal known to have changed nothing: its code is raised before a write, and it was not thrown after one. */
export const changedNothing = (error: unknown): boolean =>
  error instanceof AGBossError && RAISED_BEFORE_A_WRITE.has(error.code) && !leftByChange(error);

const refused = new WeakSet<object>();

/** `error`, marked as the refusal of a request to start an execution: no step of that execution ran (#1609). */
export function refusedStart<TError>(error: TError): TError {
  if (typeof error === "object" && error !== null) refused.add(error);
  return error;
}

/**
 * Whether `error` refused the execution it came out of before any step of it ran. One a step met — it asked for another
 * execution, which was refused — came out of a run at work, which marks it (`withinChange`).
 */
export const startRefused = (error: unknown): boolean =>
  refused.has(Object(error) as object) && !leftByChange(error);
