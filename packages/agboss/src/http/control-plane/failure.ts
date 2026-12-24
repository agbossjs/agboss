import { ValidationError } from "../../core/error-families/effect-errors.js";
import { AGBossError } from "../../core/errors.js";
import { leftByChange } from "../../core/made-change.js";
import { ControlPlaneRefusal } from "./refusal.js";

/** An error of the framework with a code of its own. */
const isCoded = (error: unknown): error is AGBossError =>
  error instanceof AGBossError && error.code !== "agboss";

/**
 * What a thrown error is answered as (#1626): a refusal of the plane as it is; a request the application finds not valid
 * `400`; any other refusal of the application — an owner that does not match, a pause that is closed — `409` (`404`
 * for one that finds nothing) with its code and a fixed text: the error's own words may carry what a store held. Anything
 * else is `500`, told to nobody.
 */
export function answerFor(error: unknown): ControlPlaneRefusal {
  if (error instanceof ControlPlaneRefusal) return error;
  // the one refusal of a request the client can mend by a field: it says which
  if (error instanceof ValidationError.TenantRequired)
    return new ControlPlaneRefusal(400, error.code, "the application needs a tenantId: name one");
  if (error instanceof ValidationError)
    return new ControlPlaneRefusal(400, "control.request-invalid", "the request is not valid");
  if (isCoded(error)) {
    const status = /not-found|unknown/u.test(error.code) ? 404 : 409;
    return new ControlPlaneRefusal(status, error.code, "the application refused the request");
  }
  return new ControlPlaneRefusal(500, "control.failed", "the request failed", { cause: error });
}

/**
 * The codes the application's changing calls raise before they write anything, so a client may be told that nothing was
 * changed. A list, not a rule: an error nobody put here may have come after a write. The calls that go on after their write
 * mark what they throw then (`made-change.ts`), so a listed code that comes late is not taken for a refusal.
 */
const RAISED_BEFORE_A_WRITE: ReadonlySet<string> = new Set([
  "app.stopping",
  "build.store-unavailable",
  "erasure.abandon-not-kept",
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
  "history.not-configured",
  "hold.invalid-argument",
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
  "validation.dto-invalid",
  "validation.tenant-required",
]);

/** What an error out of a running change is answered as: a refusal when it is known to have changed nothing, else a change that may have been made. */
export function answerForChange(error: unknown): ControlPlaneRefusal {
  if (error instanceof ControlPlaneRefusal) return error;
  if (isCoded(error) && RAISED_BEFORE_A_WRITE.has(error.code) && !leftByChange(error))
    return answerFor(error);
  return new ControlPlaneRefusal(
    500,
    isCoded(error) ? error.code : "control.failed",
    "the change failed after it was asked: it may have been made, in whole or in part",
    { mayHaveRun: true, cause: error },
  );
}
