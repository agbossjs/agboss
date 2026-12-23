import type { App } from "../app/types.js";
import { HealthStatus, type HealthReport } from "../health/health-check.js";

/** One answer of the adapter itself: a status and a JSON body. */
export interface JsonAnswer {
  readonly status: number;
  readonly body: unknown;
  /** The whole report a probe answered the verdict of: for the host's log, never for the caller. */
  readonly report?: HealthReport;
}

/** What a probe tells a caller who may be anyone: the verdict, never a component, a reason or a name. */
const aggregateOf = (report: HealthReport) => ({
  status: report.status,
  isAlive: report.isAlive,
  isBusy: report.isBusy,
  isReady: report.isReady,
});

const OK = 200;
const UNAVAILABLE = 503;

/** What `/livez` answers: `200` while the instance lives (`status` is not `Unhealthy`), else `503`, with the report. */
export async function livenessOf<TApp>(app: App<TApp>): Promise<JsonAnswer> {
  const report: HealthReport = await app.checkLiveness();
  return { status: report.isAlive ? OK : UNAVAILABLE, body: aggregateOf(report), report };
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
        status: HealthStatus.Unhealthy,
        reason: "stopping",
        isAlive: true,
        isBusy: false,
        isReady: false,
      },
    };
  const report = await app.checkReadiness();
  const isReady = options.readyWhenBusy ? report.isAlive : report.isReady;
  return { status: isReady ? OK : UNAVAILABLE, body: aggregateOf(report), report };
}

/** The host's own path (`detailedHealthPath`): ready as `/readyz` is, with the whole report — components and reasons. */
export async function detailOf<TApp>(app: App<TApp>): Promise<JsonAnswer> {
  const report = await app.checkReadiness();
  return { status: report.isReady ? OK : UNAVAILABLE, body: report };
}

const unhealthy = (report: HealthReport): HealthReport["components"] =>
  report.components.filter((component) => component.status !== HealthStatus.Healthy);

/** The components that are not healthy as the log may read them: name, kind and status — never a reason, which may be a raw dependency error. */
export const logLineOf = (report: HealthReport): string =>
  unhealthy(report)
    .map((component) => `${component.name} (${component.kind}, ${component.status})`)
    .join("; ");

/** The same with the reasons: for the host's `onError` alone, which may carry raw dependency text. */
export const reportLineOf = (report: HealthReport): string =>
  unhealthy(report)
    .map(
      (component) =>
        `${component.name} (${component.status})${component.reason === undefined ? "" : `: ${component.reason}`}`,
    )
    .join("; ");
