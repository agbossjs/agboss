import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnyTenantApp } from "../../app/types.js";
import { Clock, lazyLoad } from "../../infrastructure/clock.js";
import { frameworkLogOf, Logger, type FrameworkLog } from "../../infrastructure/logger.js";
import { ConfigError } from "../../core/error-families/config-errors.js";
import { LogPipeline } from "../../logging/log-pipeline.js";
import { kilobytes } from "../../units/index.js";
import { admitted, notifyHost, type Admission } from "./admission.js";
import { admissionOf } from "./admission-start.js";
import { pseudonymizer, type AuditParts } from "./audit.js";
import { changed } from "./change.js";
import { answerFor } from "./failure.js";
import type { ControlPlaneHttpOptions, ControlPlaneScoringLimits } from "./options.js";
import { sendData, sendError, sendRefusal } from "./refusal.js";
import { matched } from "./route-types.js";
import { requireCapability } from "./scope.js";
import { baseOf, decoded, pathUnder } from "./target.js";

/**
 * `controlPlaneHttpListener(app, options)` (#1626, ADR-0047): the authenticated operator API on `node:http`, beside
 * `a2aHttpListener` and `mcpHttpListener` — mounted by the host on any server, serving nothing outside its `base`.
 * Every request under the base is authenticated first (an unknown path is `401` to a stranger: no route is told),
 * then routed, then its capability and tenant are checked, then it runs.
 */

interface Serving {
  readonly app: AnyTenantApp;
  readonly admission: Admission;
  readonly base: string;
  readonly log: FrameworkLog;
  readonly maxBody: number;
  readonly scoringLimits: ControlPlaneScoringLimits;
  readonly audit: AuditParts;
}

async function serve(s: Serving, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = pathUnder(s.base, req);
  if (target === undefined) {
    sendError(res, 404, "control.not-found", "no such route");
    return;
  }
  const principal = await admitted(s.admission, req, res, `${req.method ?? "GET"} ${target.path}`);
  if (principal === undefined) return;
  const { CONTROL_PLANE_ROUTES } = await lazyLoad(import("./routes.js"));
  const found = matched(CONTROL_PLANE_ROUTES, target.path);
  const params = found === undefined ? undefined : decoded(found.params);
  if (found === undefined || params === undefined) {
    sendError(res, 404, "control.not-found", "no such route");
    return;
  }
  const route = found.candidates.find((candidate) => candidate.method === req.method);
  if (route === undefined) {
    sendError(res, 405, "control.method-not-allowed", "this route does not take this method", {
      allow: found.candidates.map((candidate) => candidate.method).join(", "),
    });
    return;
  }
  const requestId = randomUUID();
  res.setHeader("x-request-id", requestId);
  const { app, maxBody, scoringLimits, audit } = s;
  const { clock } = audit;
  const { query } = target;
  const context = { app, principal, req, res, params, query, maxBody, scoringLimits, clock };
  if (route.method === "POST") {
    await changed(audit, route, context, requestId);
    return;
  }
  requireCapability(context, route.capability);
  const data = await route.handle(context);
  if (data !== undefined) sendData(res, data);
}

/** The bound of a request's body: a whole number of bytes — `NaN` or `Infinity` would bound nothing. */
function maxBodyOf({ maxBodySize = kilobytes(256) }: ControlPlaneHttpOptions): number {
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 1)
    throw new ConfigError.Option({
      message: "[control.max-body-size-invalid] maxBodySize is a whole number of bytes, 1 or more",
    });
  return maxBodySize;
}

/** Refuses at the listener's start a limit that would bound nothing. */
function scoringLimitsOf(limits: ControlPlaneScoringLimits = {}): ControlPlaneScoringLimits {
  const { defaultSpendUsd, spendCeilingUsd } = limits;
  for (const [name, value] of Object.entries({ defaultSpendUsd, spendCeilingUsd }))
    if (value !== undefined && !(Number.isFinite(value) && value > 0))
      throw new ConfigError.Option({
        message: `[control.scoring-limit-invalid] reflectionScoring.${name} is an amount in USD above 0`,
      });
  return limits;
}

/** The listener: `(req, res) => void` for `http.createServer`; a failure is answered, never thrown. */
export function controlPlaneHttpListener(
  app: AnyTenantApp,
  options: ControlPlaneHttpOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  const clock = app.resolve(Clock);
  const log = frameworkLogOf(app.resolve(Logger), clock);
  const serving: Serving = {
    app,
    base: baseOf(options.base),
    maxBody: maxBodyOf(options),
    scoringLimits: scoringLimitsOf(options.reflectionScoring),
    audit: { pipeline: app.resolve(LogPipeline), clock, pseudonymOf: pseudonymizer(options, log) },
    log,
    admission: admissionOf(app, options, clock, log),
  };
  return (req, res) => {
    serve(serving, req, res).catch((error: unknown) => {
      const refusal = answerFor(error);
      if (refusal.status === 500) {
        notifyHost(options.onError, refusal.cause ?? error, req);
        serving.log.error("control.failed", "a control-plane request failed");
      }
      if (!res.headersSent) sendRefusal(res, refusal, serving.audit.clock);
      else res.destroy();
    });
  };
}
