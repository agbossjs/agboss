import type { App } from "../../../src/app/types.js";
import { HealthStatus, type HealthReport } from "../../../src/health/health-check.js";
import { Clock } from "../../../src/infrastructure/clock.js";
import { Logger, type LogEntry } from "../../../src/infrastructure/logger.js";
import { VirtualClock } from "../../../src/testing/clock.js";

/** What a probe of the fake application answers: the report of an instance with no component that is `status`. */
export const reportOf = (
  status: HealthStatus,
  state: { readonly isBusy?: boolean } = {},
): HealthReport => ({
  status,
  components: [],
  isBusy: state.isBusy ?? false,
  isAlive: status !== HealthStatus.Unhealthy,
  isReady: status !== HealthStatus.Unhealthy && state.isBusy !== true,
});

export interface FakeApp {
  readonly app: App;
  readonly clock: VirtualClock;
  readonly logged: LogEntry[];
  readonly events: string[];
  health: { liveness: HealthReport; readiness: HealthReport };
}

/** An application that is the probes, a clock and a close: what the adapter asks of it, and what it was asked, in order. */
export function fakeApp(): FakeApp {
  const clock = new VirtualClock();
  const logged: LogEntry[] = [];
  class RecordingLogger extends Logger {
    write(entry: LogEntry): void {
      logged.push(entry);
    }
  }
  const logger = new RecordingLogger();
  const events: string[] = [];
  const fake: FakeApp = {
    clock,
    logged,
    events,
    health: { liveness: reportOf(HealthStatus.Healthy), readiness: reportOf(HealthStatus.Healthy) },
    app: {
      resolve: (token: unknown) =>
        token === Logger ? logger : token === Clock ? clock : undefined,
      checkLiveness: () => Promise.resolve(fake.health.liveness),
      checkReadiness: () => Promise.resolve(fake.health.readiness),
      close: (options?: { readonly timeout?: number }) => {
        events.push(`close ${String(options?.timeout)}`);
        return Promise.resolve();
      },
    } as never,
  };
  return fake;
}
