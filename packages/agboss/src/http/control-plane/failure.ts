import { ValidationError } from "../../core/error-families/effect-errors.js";
import { AGBossError } from "../../core/errors.js";
import { changedNothing } from "../../core/made-change.js";
import { ControlPlaneRefusal } from "./refusal.js";

/** An error of the framework with a code of its own. */
const isCoded = (error: unknown): error is AGBossError =>
  error instanceof AGBossError && error.code !== "agboss";

/** Refusals whose code names an invalid request shape rather than a state conflict. */
const BAD_REQUEST_CODES: ReadonlySet<string> = new Set([
  "experiment.invalid",
  "experiment.invalid-weights",
  "experiment.too-many-variants",
]);

const SERVER_KEY_ERRORS: ReadonlySet<string> = new Set([
  "erasure.actor-key-mismatch",
  "erasure.actor-key-missing",
]);

/**
 * What a thrown error is answered as (#1626): a refusal of the plane as it is; a request the application finds not valid
 * `400`; any other refusal of the application — an owner that does not match, a pause that is closed — `409` (`404`
 * for one that finds nothing, `500` for an unavailable actor anonymisation key) with its code and a fixed text: the
 * error's own words may carry what a store held. Anything else is `500`, told to nobody.
 */
export function answerFor(error: unknown): ControlPlaneRefusal {
  if (error instanceof ControlPlaneRefusal) return error;
  // the one refusal of a request the client can mend by a field: it says which
  if (error instanceof ValidationError.TenantRequired)
    return new ControlPlaneRefusal(400, error.code, "the application needs a tenantId: name one");
  if (error instanceof ValidationError)
    return new ControlPlaneRefusal(400, "control.request-invalid", "the request is not valid");
  if (isCoded(error)) {
    const status = BAD_REQUEST_CODES.has(error.code)
      ? 400
      : SERVER_KEY_ERRORS.has(error.code)
        ? 500
        : /not-found|unknown/u.test(error.code)
          ? 404
          : 409;
    return new ControlPlaneRefusal(status, error.code, "the application refused the request", {
      cause: error,
    });
  }
  return new ControlPlaneRefusal(500, "control.failed", "the request failed", { cause: error });
}

/** What an error out of a running change is answered as: a refusal when it is known to have changed nothing, else a change that may have been made. */
export function answerForChange(error: unknown): ControlPlaneRefusal {
  if (error instanceof ControlPlaneRefusal) return error;
  if (changedNothing(error)) return answerFor(error);
  return new ControlPlaneRefusal(
    500,
    isCoded(error) ? error.code : "control.failed",
    "the change failed after it was asked: it may have been made, in whole or in part",
    { mayHaveRun: true, cause: error },
  );
}
