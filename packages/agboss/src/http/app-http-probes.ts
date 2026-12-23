import type { App } from "../app/types.js";
import type { HealthReport } from "../health/health-check.js";

/** One answer of the adapter itself: a status and a JSON body. */
export interface JsonAnswer {
  readonly status: number;
  readonly body: unknown;
}

const OK = 200;
const UNAVAILABLE = 503;

/** What `/livez` answers: `200` while the instance lives (`status` is not `Unhealthy`), else `503`, with the report. */
export async function livenessOf<TApp>(app: App<TApp>): Promise<JsonAnswer> {
  const report: HealthReport = await app.checkLiveness();
  return { status: report.isAlive ? OK : UNAVAILABLE, body: report };
}

/**
 * What `/readyz` answers: `200` when the instance takes new work, else `503` — while it is `Unhealthy`, and while it is
 * busy (every step slot taken: the load balancer's backpressure), unless `readyWhenBusy` says a busy instance is ready.
 * Once the drain began it is `503` with the reason `stopping` and no store is asked.
 */
export async function readinessOf<TApp>(
  app: App<TApp>,
  options: { readonly readyWhenBusy: boolean; readonly isDraining: boolean },
): Promise<JsonAnswer> {
  if (options.isDraining)
    return {
      status: UNAVAILABLE,
      body: {
        status: "unhealthy",
        reason: "stopping",
        isAlive: true,
        isBusy: false,
        isReady: false,
      },
    };
  const report = await app.checkReadiness();
  const isReady = options.readyWhenBusy ? report.isAlive : report.isReady;
  return { status: isReady ? OK : UNAVAILABLE, body: report };
}
