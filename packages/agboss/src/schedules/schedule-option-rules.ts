import { violation, type RuleViolation } from "../graph/rule-error.js";
import { shownLimit } from "../graph/count-limit.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "./schedule-policies.js";
import type { ScheduleMeta } from "./schedule.decorator.js";

/** The values a schedule chooses among (#1615): a policy from outside the compiler — JavaScript, a cast — is refused, never read as another one. */

const shown = (value: unknown): string =>
  typeof value === "string" ? JSON.stringify(value) : String(value);

/** `whenNonWorking is "later", none of ScheduleCalendarPolicy.Skip, …`. */
function policyProblem(
  option: string,
  value: unknown,
  policy: string,
  names: Readonly<Record<string, string>>,
): string[] {
  const known = Object.entries(names);
  if (known.some(([, one]) => one === value)) return [];
  const listed = known.map(([key, one]) => `${policy}.${key} ("${one}")`).join(", ");
  return [`${option} is ${shown(value)}, none of ${listed}`];
}

/** `[schedule.option-invalid]`: a policy that does not exist, an `enabled` that is no boolean, a `maxCalendarProbes` that is no count. */
export function optionViolations(meta: ScheduleMeta): RuleViolation[] {
  const { name, maxCalendarProbes } = meta;
  const enabled: unknown = meta.enabled;
  const problems = [
    ...policyProblem(
      "overlapPolicy",
      meta.overlapPolicy,
      "ScheduleOverlapPolicy",
      ScheduleOverlapPolicy,
    ),
    ...policyProblem(
      "misfirePolicy",
      meta.misfirePolicy,
      "ScheduleMisfirePolicy",
      ScheduleMisfirePolicy,
    ),
    ...policyProblem(
      "whenNonWorking",
      meta.whenNonWorking,
      "ScheduleCalendarPolicy",
      ScheduleCalendarPolicy,
    ),
    ...(typeof enabled === "boolean"
      ? []
      : [`enabled is ${shown(enabled)}, neither true nor false`]),
    ...(Number.isInteger(maxCalendarProbes) && maxCalendarProbes > 0
      ? []
      : [`maxCalendarProbes is ${shownLimit(maxCalendarProbes)}, not a whole number from 1`]),
  ];
  return problems.map((problem) =>
    violation("schedule.option-invalid", `${name}: ${problem}`, [name]),
  );
}
