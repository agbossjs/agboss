import type { IncomingMessage, ServerResponse } from "node:http";
import type { AnyTenantApp } from "../../app/types.js";
import { Clock } from "../../infrastructure/clock.js";
import { frameworkLogOf, Logger, type FrameworkLog } from "../../infrastructure/logger.js";
import { ValidationError } from "../../core/error-families/effect-errors.js";
import { admitted, notifyHost, type Admission } from "./admission.js";
import { admissionOf } from "./admission-start.js";
import type { ControlPlaneHttpOptions } from "./options.js";
import { ControlPlaneRefusal, sendData, sendError } from "./refusal.js";
import { matched, type Route } from "./route-types.js";
import { READ_ROUTES } from "./routes-read.js";
import { requireCapability } from "./scope.js";
import { baseOf, decoded, pathUnder } from "./target.js";

/**
 * `controlPlaneHttpListener(app, options)` (#1626, ADR-0047): the authenticated operator API on `node:http`, beside
 * `a2aHttpListener` and `mcpHttpListener` — mounted by the host on any server, serving nothing outside its `base`.
 * Every request under the base is authenticated first (an unknown path is `401` to a stranger: no route is told),
 * then routed, then its capability and tenant are checked, then it runs.
 */

/** What a thrown error is answered as: a refusal as it is, a request the application refuses as `400`, anything else `500` without its text. */
function answerFor(error: unknown): ControlPlaneRefusal {
  if (error instanceof ControlPlaneRefusal) return error;
  if (error instanceof ValidationError)
    return new ControlPlaneRefusal(400, "control.request-invalid", "the request is not valid");
  return new ControlPlaneRefusal(500, "control.failed", "the request failed");
}

interface Serving {
  readonly app: AnyTenantApp;
  readonly admission: Admission;
  readonly routes: readonly Route[];
  readonly base: string;
  readonly log: FrameworkLog;
}

async function serve(s: Serving, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = pathUnder(s.base, req);
  if (target === undefined) {
    sendError(res, 404, "control.not-found", "no such route");
    return;
  }
  const principal = await admitted(s.admission, req, res, `${req.method ?? "GET"} ${target.path}`);
  if (principal === undefined) return;
  const found = matched(s.routes, target.path);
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
  const context = { app: s.app, principal, req, res, params, query: target.query };
  requireCapability(context, route.capability);
  const data = await route.handle(context);
  if (data !== undefined) sendData(res, data);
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
    routes: READ_ROUTES,
    log,
    admission: admissionOf(app, options, clock, log),
  };
  return (req, res) => {
    serve(serving, req, res).catch((error: unknown) => {
      const refusal = answerFor(error);
      if (refusal.status === 500) {
        notifyHost(options.onError, error, req);
        serving.log.error("control.failed", "a control-plane request failed");
      }
      if (!res.headersSent) sendError(res, refusal.status, refusal.code, refusal.message);
      else res.destroy();
    });
  };
}
