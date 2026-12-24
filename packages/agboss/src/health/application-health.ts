import { BuildStatus, type PackageProvenanceSummary } from "../manifest/build-status.js";
import { SWEEP_EVERY } from "../infrastructure/recovery.js";
import { waitOf } from "../infrastructure/clock.js";
import { runsBackground } from "../app/execution-role.js";
import { PAUSE_TIMERS_EVERY } from "../application/pause-timers.js";
import { componentReportOf, type ProbeOutcome } from "./health-probe.js";
import {
  HealthComponentKind,
  HealthStatus,
  type HealthComponentReport,
  type HealthReport,
} from "./health-check.js";
import type { ApplicationHealth, HealthSources } from "./health-sources.js";
import { readinessProbes } from "./readiness-checks.js";

/**
 * The probes of an application instance (#300), loaded on first use. Liveness reads only what the
 * instance knows itself — whether it is stopping, when its recovery loop last ended a sweep —
 * readiness adds the checks that reach outside (`readiness-checks.ts`). Both resolve with the
 * report, whatever a check does.
 */

/** A sweep that ended longer ago than this is stuck: three sweep intervals. */
export const STUCK_AFTER = waitOf(SWEEP_EVERY * 3);

/** A tick of the pause timers that ended longer ago than this is stuck: three intervals. */
export const TIMERS_STUCK_AFTER = waitOf(PAUSE_TIMERS_EVERY * 3);

const HEALTHY: ProbeOutcome = { status: HealthStatus.Healthy };

/** How bad each status is: the report's status is its worst component's. */
const SEVERITY: Readonly<Record<HealthStatus, number>> = {
  [HealthStatus.Healthy]: 0,
  [HealthStatus.Degraded]: 1,
  [HealthStatus.Unhealthy]: 2,
};

const worstOf = (components: readonly HealthComponentReport[]): HealthStatus =>
  components.reduce<HealthStatus>(
    (worst, { status }) => (SEVERITY[status] > SEVERITY[worst] ? status : worst),
    HealthStatus.Healthy,
  );

/** Whether every step slot is taken: no capped slot is free (never without a cap). */
const isBusyOf = (sources: HealthSources): boolean => sources.stepSlots?.freeSlots() === 0;

export const healthReportOf = (
  components: readonly HealthComponentReport[],
  isBusy: boolean,
): HealthReport => {
  const status = worstOf(components);
  const isAlive = status !== HealthStatus.Unhealthy;
  return { status, components, isBusy, isAlive, isReady: isAlive && !isBusy };
};

/** The instance itself: `Unhealthy` from `app.close()` on, and while its workers failed to start (#1609: it claims nothing). */
function applicationOutcome(sources: HealthSources): ProbeOutcome {
  if (sources.isStopping()) return { status: HealthStatus.Unhealthy, reason: "stopping" };
  const failure = sources.workerFailure?.();
  return failure === undefined ? HEALTHY : { status: HealthStatus.Unhealthy, reason: failure };
}

/** The recovery loop: stopped with the instance, or stuck when its last sweep is too old. */
function recoveryLoopOutcome(sources: HealthSources): ProbeOutcome {
  const { sweep, infrastructure } = sources;
  if (sweep.isStopped()) return { status: HealthStatus.Unhealthy, reason: "stopped" };
  const since = infrastructure.clock.now().getTime() - sweep.lastSweptAt().getTime();
  if (since <= STUCK_AFTER) return HEALTHY;
  return {
    status: HealthStatus.Unhealthy,
    reason: `stuck: its last sweep ended ${String(since / 1000)} s ago (more than ${String(STUCK_AFTER / 1000)} s)`,
  };
}

/** The pause timers: stopped with the instance, or stuck when their last tick is too old. */
function pauseTimersOutcome(sources: HealthSources): ProbeOutcome {
  const { timers, infrastructure } = sources;
  if (timers.isStopped()) return { status: HealthStatus.Unhealthy, reason: "stopped" };
  const since = infrastructure.clock.now().getTime() - timers.lastTickAt().getTime();
  if (since <= TIMERS_STUCK_AFTER) return HEALTHY;
  return {
    status: HealthStatus.Unhealthy,
    reason: `stuck: its last tick ended ${String(since / 1000)} s ago (more than ${String(TIMERS_STUCK_AFTER / 1000)} s)`,
  };
}

/** Liveness's components: no I/O, so each takes no time. */
const livenessComponents = (sources: HealthSources): HealthComponentReport[] => [
  ...buildComponentsOf(sources),
  componentReportOf(
    { name: sources.application, kind: HealthComponentKind.Application },
    applicationOutcome(sources),
    waitOf(0),
  ),
  ...backgroundComponentsOf(sources),
];

/** The recovery loop and the pause timers: components only of a role that runs them (#1614). */
const backgroundComponentsOf = (sources: HealthSources): HealthComponentReport[] =>
  sources.role !== undefined && !runsBackground(sources.role)
    ? []
    : [
        componentReportOf(
          { name: "recovery-loop", kind: HealthComponentKind.RecoveryLoop },
          recoveryLoopOutcome(sources),
          waitOf(0),
        ),
        componentReportOf(
          { name: "pause-timers", kind: HealthComponentKind.PauseTimers },
          pauseTimersOutcome(sources),
          waitOf(0),
        ),
      ];

/** The build (#1461): its identity is the report's name; an unattested start on purpose is `Degraded`, with its reason. */
function buildComponentsOf(sources: HealthSources): HealthComponentReport[] {
  const { build } = sources;
  if (build === undefined || build.status === BuildStatus.Unattested) return [];
  const outcome: ProbeOutcome =
    build.status === BuildStatus.Attested
      ? HEALTHY
      : {
          status: HealthStatus.Degraded,
          reason: `started unattested on purpose: ${build.reason ?? ""}`,
        };
  return [
    componentReportOf(
      { name: build.buildId ?? "unattested", kind: HealthComponentKind.Build },
      outcome,
      waitOf(0),
    ),
    ...(build.packages ?? []).map((one) => provenanceComponentOf(one)),
  ];
}

/** A sealed `@agboss/*` package (#1485): its version and the commit it was built from; `Degraded` under a signed override. */
function provenanceComponentOf(one: PackageProvenanceSummary): HealthComponentReport {
  const overridden = one.status === "overridden";
  return componentReportOf(
    {
      name: `${one.name}@${one.version} ${one.commitHash}`,
      kind: HealthComponentKind.PackageProvenance,
    },
    overridden
      ? {
          status: HealthStatus.Degraded,
          reason: `[supply-chain.provenance-overridden] ${one.overrideReason ?? ""}`,
        }
      : HEALTHY,
    waitOf(0),
  );
}

export function applicationHealthOf(sources: HealthSources): ApplicationHealth {
  return {
    checkLiveness: () =>
      Promise.resolve(healthReportOf(livenessComponents(sources), isBusyOf(sources))),
    checkReadiness: async () => {
      const live = livenessComponents(sources);
      const reached = await Promise.all(readinessProbes(sources));
      return healthReportOf([...live, ...reached], isBusyOf(sources));
    },
  };
}
