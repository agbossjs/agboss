import type { ExpectationRecorder } from "./expectation-reservoir.js";
import type { BuiltApp } from "../app/create-app.js";
import type { Class } from "../components/injection.js";
import type { AssembledApplication } from "./assemble.js";
import type { GracefulStop } from "./graceful-stop.js";
import type {
  ApplicationHealth,
  HealthSources,
  ProjectHealthCheck,
} from "../health/health-sources.js";
import { healthCheckOf, type HealthCheckHandler } from "../health/health-check.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { RecoverySweep } from "../infrastructure/recovery.js";
import type { PauseTimers } from "./pause-timers.js";
import { modelProvidersOf } from "../models/resolution.js";
import type { StepCapacity } from "../app/step-slots.js";
import type { StartedBuild } from "../manifest/build-status.js";
import type { ExecutionRole } from "../app/execution-role.js";
import { lazyLoad } from "../infrastructure/clock.js";

/**
 * The probes of an instance, loaded on first use (QUALITY.md → Design: a runtime subsystem loads
 * lazily) — the root import keeps only the decorator, the result builders and the enums.
 */
function lazyApplicationHealth(sources: HealthSources): ApplicationHealth {
  let loaded: Promise<ApplicationHealth> | undefined;
  const health = (): Promise<ApplicationHealth> =>
    (loaded ??= lazyLoad(import("../health/application-health.js")).then((module) =>
      module.applicationHealthOf(sources),
    ));
  return {
    checkLiveness: async () => (await health()).checkLiveness(),
    checkReadiness: async () => (await health()).checkReadiness(),
  };
}

/**
 * The probes of one application instance (#300): what `app.checkLiveness()` and
 * `app.checkReadiness()` read — its stop, its recovery sweep, its stores and clock, its model
 * providers and the project's `@HealthCheck`s, created by its container at start.
 */

/** What an instance's probes are made of besides the application. */
export interface InstanceHealthParts {
  readonly stop: GracefulStop;
  readonly sweep: RecoverySweep;
  readonly timers: PauseTimers;
  readonly infrastructure: Infrastructure;
  /** The instance's step slots (#332): readiness reports them when the application caps them. */
  readonly stepSlots?: StepCapacity | undefined;
  /** The build the instance runs (#1461). */
  readonly build?: StartedBuild | undefined;
  /** The instance's window of ended executions (#1550): readiness summarizes it. */
  readonly expectations?: ExpectationRecorder | undefined;
  /** Which duties the instance runs (#1614): liveness reads the loops only of a role that runs them. */
  readonly role?: ExecutionRole | undefined;
  /** Why the instance's workers did not start (#1609). */
  readonly workerFailure?: (() => string | undefined) | undefined;
}

/** The project's checks, each with its instance (created at start: its dependencies fail there). */
function projectChecksOf(
  checks: readonly Class[],
  workflows: readonly BuiltApp[],
): readonly ProjectHealthCheck[] {
  const [first] = workflows;
  if (first === undefined) return [];
  return checks.flatMap((cls) => {
    const meta = healthCheckOf(cls);
    // `@HealthCheck` types the class as a `HealthCheckHandler` (its decorator's constraint)
    return meta === undefined
      ? []
      : [{ meta, handler: first.app.resolve(cls) as HealthCheckHandler }];
  });
}

export function instanceHealthOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
  parts: InstanceHealthParts,
): ApplicationHealth {
  return lazyApplicationHealth({
    application: assembled.name,
    isStopping: () => parts.stop.isStopping(),
    sweep: parts.sweep,
    timers: parts.timers,
    infrastructure: parts.infrastructure,
    modelProviders: modelProvidersOf(assembled.providers),
    healthChecks: projectChecksOf(assembled.healthChecks, workflows),
    storage: assembled.storage,
    stepSlots: parts.stepSlots,
    build: parts.build,
    expectations: parts.expectations,
    role: parts.role,
    workerFailure: parts.workerFailure,
  });
}
