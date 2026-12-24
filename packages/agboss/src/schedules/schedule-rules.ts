import { listedClassesOf } from "../application/application-rules.js";
import type { ApplicationOptions } from "../application/application.js";
import { workingCalendarViolations } from "../calendar/calendar-source.js";
import type { ComponentOptions } from "../components/component-options.js";
import type { Class } from "../components/injection.js";
import { kindSuffixProblem } from "../flow/names.js";
import { ComponentKind } from "../flow/runtime/records.js";
import { shownLimit } from "../graph/count-limit.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { days, seconds } from "../units/index.js";
import { MAX_TIMEOUT, timerProblemOf } from "../units/timer-limits.js";
import { cadenceProblem } from "./schedule-cadence.js";
import { inputViolations, startsOf } from "./schedule-input-rules.js";
import { optionViolations } from "./schedule-option-rules.js";
import type { ScheduleMeta } from "./schedule.decorator.js";

/**
 * The rules of `@Application({ schedules })` (#1615), as the selected profiles leave them: every listed class is a
 * `@Schedule` with a name of its own, its cadence has slots, its start is one of the application's and gets an input it
 * takes, its bounds are durations and its calendar can work. Loaded with the assembly, never by the root import.
 */

/** Two looks of an instance for due schedules: a slot with a shorter grace could be over before anyone looked. */
const MIN_GRACE = seconds(10);
const MIN_INTERVAL = seconds(10);
const MAX_INTERVAL = days(365);

const classNameOf = (cls: Class): string => cls.name || "(anonymous class)";

const isPositive = (value: number): boolean => Number.isFinite(value) && value > 0;

/** `[schedule.interval-invalid]`, or the problem of its cron and its zone. */
function cadenceViolations(meta: ScheduleMeta): RuleViolation[] {
  const { name, cron, every } = meta;
  const isInterval = every !== undefined && cron === undefined;
  if (isInterval && !(Number.isInteger(every) && every >= MIN_INTERVAL && every <= MAX_INTERVAL))
    return [
      violation(
        "schedule.interval-invalid",
        `${name}: every is ${shownLimit(every)}, not a whole number of milliseconds from 10 seconds to 365 days`,
        [name],
      ),
    ];
  const found = cadenceProblem(meta);
  return found === undefined ? [] : [violation(found.code, `${name}: ${found.problem}`, [name])];
}

/** The bounds of a schedule: durations a timer and a comparison can take. */
function boundViolations(meta: ScheduleMeta): RuleViolation[] {
  const { name, timeout, misfireGrace, calendarSearchWindow } = meta;
  const timer =
    timerProblemOf("timeout", timeout, MAX_TIMEOUT) ??
    (timeout > 0 ? undefined : `timeout is ${String(timeout)}, not a positive duration`);
  return [
    ...(timer === undefined
      ? []
      : [violation("limits.timeout-invalid", `${name}: ${timer}`, [name])]),
    ...(isPositive(misfireGrace) && misfireGrace >= MIN_GRACE
      ? []
      : [
          violation(
            "schedule.misfire-grace-invalid",
            `${name}: misfireGrace is ${shownLimit(misfireGrace)}, not a duration of at least 10 seconds — an instance looks for due schedules every 5, a shorter grace would drop slots at random`,
            [name],
          ),
        ]),
    ...(isPositive(calendarSearchWindow)
      ? []
      : [
          violation(
            "schedule.calendar-search-window-invalid",
            `${name}: calendarSearchWindow is ${shownLimit(calendarSearchWindow)}, not a positive duration`,
            [name],
          ),
        ]),
  ];
}

const nameViolations = (name: string): RuleViolation[] => {
  const problem = kindSuffixProblem(name, ComponentKind.Schedule);
  return problem === undefined ? [] : [violation(problem.code, problem.message, [name])];
};

/** Two listed schedules of one name: their state would be one row. */
function duplicateViolations(
  application: string,
  schedules: readonly (readonly [Class, ScheduleMeta])[],
): RuleViolation[] {
  const byName = new Map<string, Class[]>();
  for (const [cls, { name }] of schedules) byName.set(name, [...(byName.get(name) ?? []), cls]);
  return [...byName].flatMap(([name, classes]) =>
    classes.length < 2
      ? []
      : [
          violation(
            "schedule.duplicate-name",
            `"${name}" names ${classes.map(classNameOf).join(" and ")} in ${application}'s schedules — give each its own name`,
            [application],
          ),
        ],
  );
}

/** Every broken rule of the application's schedules, all at once. */
export function scheduleViolations(
  options: ApplicationOptions,
  components: ComponentOptions,
): RuleViolation[] {
  const listed = options.schedules ?? [];
  if (listed.length === 0) return [];
  const starts = startsOf(options);
  const providers = listedClassesOf(options);
  const known = listed.flatMap((cls): (readonly [Class, ScheduleMeta])[] => {
    const meta = components.scheduleMetaOf(cls);
    return meta === undefined ? [] : [[cls, meta]];
  });
  const undecorated = listed
    .filter((cls) => components.scheduleMetaOf(cls) === undefined)
    .map((cls) =>
      violation(
        "schedule.not-a-schedule",
        `${classNameOf(cls)} in ${options.name}'s schedules has no @Schedule({ name, start, … }) decorator`,
        [options.name],
      ),
    );
  return [
    ...undecorated,
    ...known.flatMap(([cls, meta]) => [
      ...nameViolations(meta.name),
      ...cadenceViolations(meta),
      ...inputViolations(options, starts, cls, meta),
      ...boundViolations(meta),
      ...optionViolations(meta),
      ...workingCalendarViolations(meta.name, meta.calendar, providers),
    ]),
    ...duplicateViolations(options.name, known),
  ];
}
