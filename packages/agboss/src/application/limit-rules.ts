import { shownLimit } from "../graph/count-limit.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { MAX_TIMEOUT, timerProblemOf } from "../units/timer-limits.js";
import { providerTimeoutViolations } from "../models/provider-mode-rules.js";
import type { Provider } from "../components/injection.js";
import type { ApplicationOptions } from "./application.js";
import type { SoftLimitOptions } from "./soft-limits.js";
import { queueFairnessViolations } from "./queue-fairness.js";
import { recoveryViolations } from "./recovery-options.js";

/**
 * `shutdownTimeout` and `compensationTimeout` bound a timer: above `MAX_TIMEOUT` (24 hours) Node
 * would fire it at once (#1141), a shutdown that gives up and an undo that times out immediately.
 */
function timerSettingViolations(options: ApplicationOptions): RuleViolation[] {
  const fields = [
    ["executionLimits.shutdownTimeout", options.executionLimits?.shutdownTimeout],
    ["executionLimits.compensationTimeout", options.executionLimits?.compensationTimeout],
    ["executionLimits.childClaimTimeout", options.executionLimits?.childClaimTimeout],
    ["executionLimits.erasureLookTimeout", options.executionLimits?.erasureLookTimeout],
    ["executionLimits.maxErasureRetryPause", options.executionLimits?.maxErasureRetryPause],
    ["isolatedWorker.startTimeout", options.isolatedWorker?.startTimeout],
  ] as const;
  return fields.flatMap(([field, value]) => {
    const problem = value === undefined ? undefined : timerProblemOf(field, value, MAX_TIMEOUT);
    return problem === undefined
      ? []
      : [violation("limits.timeout-invalid", `its ${problem}`, [options.name])];
  });
}

/** `pendingCallWarningAfter` (#1843) is a time to wait, not a timer: any positive duration. */
function warningAfterViolations(options: ApplicationOptions): RuleViolation[] {
  const value = options.pendingCallWarningAfter;
  if (value === undefined || isPositiveFinite(value)) return [];
  const message = `its pendingCallWarningAfter is ${shownLimit(value)}, not a positive duration — hours(24) is the default`;
  return [violation("limits.timeout-invalid", message, [options.name])];
}

/** `maxConcurrentSteps` is a whole number of steps from 1 (#332): 0 would stop the instance. */
function stepCapViolations(options: ApplicationOptions): RuleViolation[] {
  const value = options.executionLimits?.maxConcurrentSteps;
  if (value === undefined || (Number.isInteger(value) && value >= 1)) return [];
  const message =
    `its executionLimits.maxConcurrentSteps is ${String(value)}, not a whole number of steps from 1 — ` +
    "@Application({ executionLimits: { maxConcurrentSteps: 32 } }) lets 32 steps of this instance work at once";
  return [violation("limits.max-concurrent-steps-invalid", message, [options.name])];
}

/** `maxAnswerTakes` is a whole number from 1 (#1614): 0 would leave every answer to the sweep. */
function answerTakeViolations(options: ApplicationOptions): RuleViolation[] {
  const value = options.executionLimits?.maxAnswerTakes;
  if (value === undefined || (Number.isInteger(value) && value >= 1)) return [];
  const message =
    `its executionLimits.maxAnswerTakes is ${String(value)}, not a whole number from 1 — ` +
    "@Application({ executionLimits: { maxAnswerTakes: 10 } }) lets this instance try to take 10 answered executions at once";
  return [violation("limits.max-answer-takes-invalid", message, [options.name])];
}

/** The application's providers and, besides them, the model provider it names (#1313): checked like a listed one. */
export const withNamedModelProvider = (options: ApplicationOptions): readonly Provider[] => [
  ...new Set([
    ...(options.providers ?? []),
    ...(options.modelProvider === undefined ? [] : [options.modelProvider]),
  ]),
];

// `Number.isFinite` is false for a text, a bigint and NaN, so what it passes compares as the number it is
const isPositiveFinite = (value: unknown): boolean => Number.isFinite(value) && Number(value) > 0;

/** The problems of the ceilings: each a number above 0. */
function ceilingProblemsOf(limits: SoftLimitOptions): string[] {
  const keys = ["maxExpectedDuration", "maxExpectedOutputTokens", "maxExpectedUsd"] as const;
  return keys.flatMap((key) =>
    limits[key] === undefined || isPositiveFinite(limits[key])
      ? []
      : [`${key} must be a number above 0, got ${String(limits[key])}`],
  );
}

/** The problems of the factor and the mark: a factor above 1, a boolean. */
function factorProblemsOf({ exceedP99Factor, markAnomaly }: SoftLimitOptions): string[] {
  const isFactor = Number.isFinite(exceedP99Factor) && Number(exceedP99Factor) > 1;
  return [
    ...(exceedP99Factor === undefined || isFactor
      ? []
      : [`exceedP99Factor must be a number above 1, got ${String(exceedP99Factor)}`]),
    ...(markAnomaly === undefined || typeof markAnomaly === "boolean"
      ? []
      : [`markAnomaly must be true or false, got ${String(markAnomaly)}`]),
  ];
}

/**
 * The problems of a declared `softLimits` (`[soft-limits.invalid-threshold]`): a factor that is not a
 * finite number above 1, a ceiling that is not a finite number above 0, a `markAnomaly` that is not a
 * boolean, or limits that set nothing.
 */
export function softLimitProblemsOf(limits: SoftLimitOptions): readonly string[] {
  const problems = [...factorProblemsOf(limits), ...ceilingProblemsOf(limits)];
  const sets = [
    limits.exceedP99Factor,
    limits.maxExpectedDuration,
    limits.maxExpectedOutputTokens,
    limits.maxExpectedUsd,
  ].some((value) => value !== undefined);
  return sets || problems.length > 0
    ? problems
    : [
        "it sets no threshold: give exceedP99Factor, maxExpectedDuration, maxExpectedOutputTokens or maxExpectedUsd",
      ];
}

/** A declared `softLimits` that holds a threshold no run can be held to (#1550). */
export const softLimitViolations = (
  limits: SoftLimitOptions | undefined,
  owner: string,
): RuleViolation[] =>
  limits === undefined
    ? []
    : softLimitProblemsOf(limits).map((problem) =>
        violation("soft-limits.invalid-threshold", `its softLimits: ${problem}`, [owner]),
      );

/** The application's limits: its caps, its timers (#1141), its soft limits (#1550) and its providers' timeouts. */
export const limitViolations = (options: ApplicationOptions): RuleViolation[] => [
  ...softLimitViolations(options.defaults?.softLimits, options.name),
  ...stepCapViolations(options),
  ...answerTakeViolations(options),
  ...queueFairnessViolations(options),
  ...recoveryViolations(options),
  ...timerSettingViolations(options),
  ...warningAfterViolations(options),
  ...providerTimeoutViolations(options.name, withNamedModelProvider(options)),
];
