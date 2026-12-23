import { ValidationError } from "../../core/error-families/effect-errors.js";
import { AGBossError } from "../../core/errors.js";
import { ControlPlaneRefusal } from "./refusal.js";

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
  if (error instanceof AGBossError && error.code !== "agboss") {
    const status = /not-found|unknown/u.test(error.code) ? 404 : 409;
    return new ControlPlaneRefusal(status, error.code, "the application refused the request");
  }
  return new ControlPlaneRefusal(500, "control.failed", "the request failed");
}
