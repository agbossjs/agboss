import { violation, type RuleViolation } from "../graph/rule-error.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { MAX_TIMEOUT, timerProblemOf } from "../units/timer-limits.js";
import type { ApplicationOptions } from "./application.js";

/**
 * `@Application({ deployment })` (#1465, ADR-0043): how the instances of one application tell a deployment what builds
 * are alive. Each instance renews a liveness row every `heartbeatInterval`; a build whose rows are all older than
 * `livenessTtl` is not alive, and an execution no live build can continue is held rather than stranded.
 */
export interface ApplicationDeploymentOptions {
  /** How often an instance renews its liveness row. Default `seconds(30)`; at most 24 hours (`[limits.timeout-invalid]`). */
  readonly heartbeatInterval?: Milliseconds;
  /**
   * How long a row counts as alive after its last beat, so that a long pause (a collection, a slow store) never reads as a
   * death. Default `seconds(150)`, five intervals; not below `heartbeatInterval` (`[limits.timeout-invalid]`).
   */
  readonly livenessTtl?: Milliseconds;
  /**
   * The application scales to zero (#786): no instance is alive between two requests, so the absence of a live build is
   * no proof that it is dead. The highest registered build with no instance alive is not held for it, and an older build's
   * execution is held only once the build that finds it has been registered for `livenessTtl`. Default `false`.
   */
  readonly scaleToZero?: boolean;
  /**
   * With `scaleToZero`: older builds may still be woken (a traffic split between revisions), so an execution of an older
   * build is not held for want of a live instance of it. It then expires as its deadline says. Default `false`; no
   * effect without `scaleToZero`.
   */
  readonly allowScaledToZeroOlderBuilds?: boolean;
}

/** The deployment an application runs with: each set value, else its default. */
export interface ApplicationDeployment {
  readonly heartbeatInterval: Milliseconds;
  readonly livenessTtl: Milliseconds;
  readonly scaleToZero: boolean;
  readonly allowScaledToZeroOlderBuilds: boolean;
}

/** How often an instance renews its liveness row. */
export const DEFAULT_HEARTBEAT_INTERVAL: Milliseconds = seconds(30);
/** How long a row counts as alive after its last beat: five intervals. */
export const DEFAULT_LIVENESS_TTL: Milliseconds = seconds(150);

/** `@Application({ deployment })` with the defaults filled in; only `true` turns a flag on. */
export const deploymentOf = (
  options: ApplicationDeploymentOptions | undefined,
): ApplicationDeployment => ({
  heartbeatInterval: options?.heartbeatInterval ?? DEFAULT_HEARTBEAT_INTERVAL,
  livenessTtl: options?.livenessTtl ?? DEFAULT_LIVENESS_TTL,
  scaleToZero: options?.scaleToZero === true,
  allowScaledToZeroOlderBuilds: options?.allowScaledToZeroOlderBuilds === true,
});

/** The timers of `deployment` bound a wait: a positive duration up to 24 hours, the TTL not below the interval. */
export function deploymentViolations(options: ApplicationOptions): RuleViolation[] {
  const given = deploymentOf(options.deployment);
  const fields = [
    ["deployment.heartbeatInterval", options.deployment?.heartbeatInterval],
    ["deployment.livenessTtl", options.deployment?.livenessTtl],
  ] as const;
  const problems = fields.flatMap(([field, value]) => {
    if (value === undefined) return [];
    const problem = timerProblemOf(field, value, MAX_TIMEOUT);
    if (problem !== undefined) return [problem];
    return value > 0 ? [] : [`${field} is ${String(value)}, not a positive duration`];
  });
  if (problems.length === 0 && given.livenessTtl < given.heartbeatInterval)
    problems.push(
      `deployment.livenessTtl is ${String(given.livenessTtl)} ms, below deployment.heartbeatInterval (${String(given.heartbeatInterval)} ms): every row would read as dead before its next beat`,
    );
  return problems.map((problem) =>
    violation("limits.timeout-invalid", `its ${problem}`, [options.name]),
  );
}
