import type { AssembledApplication } from "../application/assemble.js";
import { calendarNameOf, declaredGridOfClass } from "../calendar/calendar-source.js";
import type {
  WorkingCalendarHandler,
  WorkingCalendarSource,
} from "../calendar/working-calendar.js";
import { isWorkingWeek } from "../calendar/working-week.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { startsOf } from "../schedules/schedule-input-rules.js";
import { cadenceSpecOf, slotsOf } from "../schedules/schedule-cadence.js";
import { calendarProbeOf, CalendarProbes } from "../schedules/calendar-probes.js";
import {
  isDueSlot,
  isUnfinished,
  nextDueSlot,
  type NextSlot,
} from "../schedules/schedule-calendar.js";
import {
  ScheduleMisfirePolicy,
  type ScheduleCalendarPolicy,
  type ScheduleOverlapPolicy,
} from "../schedules/schedule-policies.js";
import type { ScheduleMeta } from "../schedules/schedule.decorator.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import { systemClock } from "../infrastructure/clock.js";
import { durationLabel } from "../units/duration-label.js";

/**
 * The schedules of an application in `agboss describe` (#1615): how each is declared under the selected profiles, and — in
 * the text — the next instants it fires at. The instants are worked out from the declaration alone: a calendar that is a
 * project's own code is not asked.
 */

/** One `@Schedule` as the profiles leave it. */
export interface DescribedSchedule {
  readonly name: string;
  readonly description?: string;
  readonly workflow: string;
  readonly start: string;
  /** `cron "0 9 * * 1-5" in Europe/Berlin` or `every 300000 ms`. */
  readonly cadence: string;
  /** The name of its working calendar and what it does with a slot outside it; absent = every slot counts. */
  readonly calendar?: { readonly name: string; readonly whenNonWorking: ScheduleCalendarPolicy };
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly misfirePolicy: ScheduleMisfirePolicy;
  readonly misfireGrace: number;
  readonly enabled: boolean;
}

/** How many of a schedule's next firings the text shows. */
const SHOWN = 3;

const metasOf = (assembled: AssembledApplication): readonly ScheduleMeta[] =>
  assembled.schedules.flatMap((cls) => assembled.componentOptions.scheduleMetaOf(cls) ?? []);

/** Every schedule of the application, in the order listed. */
export function describedSchedulesOf(
  assembled: AssembledApplication,
): readonly DescribedSchedule[] {
  const starts = startsOf({ workflows: assembled.workflows.map((one) => one.graph.type) });
  return metasOf(assembled).map((meta) => ({
    name: meta.name,
    ...(meta.description === undefined ? {} : { description: meta.description }),
    workflow: starts.get(meta.start) ?? "",
    start: declarationOf(meta.start)?.options.name ?? meta.start.name,
    cadence: cadenceSpecOf(meta),
    ...(meta.calendar === undefined
      ? {}
      : { calendar: { name: calendarNameOf(meta.calendar), whenNonWorking: meta.whenNonWorking } }),
    overlapPolicy: meta.overlapPolicy,
    misfirePolicy: meta.misfirePolicy,
    misfireGrace: meta.misfireGrace,
    enabled: meta.enabled,
  }));
}

/** The grid a calendar is by its declaration; `undefined` for a project's own code. */
function gridOf(source: WorkingCalendarSource): WorkingCalendarHandler | undefined {
  if (typeof source === "function") return declaredGridOfClass(source);
  return isWorkingWeek(source) ? source : undefined;
}

const instants = (found: readonly number[]): string =>
  found.map((at) => new Date(at).toISOString()).join(", ");

const tenantIdOf = ({ tenant }: ScheduleMeta): string =>
  (tenant as { readonly tenantId?: string } | undefined)?.tenantId ?? DEFAULT_TENANT_ID;

/** Why no firing is shown: none in the window, or not found by the probes of one evaluation. */
const noTimeOf = (meta: ScheduleMeta, answer: NextSlot): string =>
  isUnfinished(answer)
    ? `no slot in working time found in ${String(meta.maxCalendarProbes)} probes of its calendar: the search goes on as it runs`
    : `dormant: no slot in working time within ${durationLabel(meta.calendarSearchWindow)} of its next one`;

/** `next 2026-12-24T08:00:00.000Z, …`, or why there is none. */
async function timesOf(meta: ScheduleMeta, now: Date): Promise<string> {
  const grid = meta.calendar === undefined ? undefined : gridOf(meta.calendar);
  const options = {
    slots: slotsOf(meta),
    policy: meta.whenNonWorking,
    calendarSearchWindow: meta.calendarSearchWindow,
    ...(grid === undefined
      ? {}
      : {
          calendar: new CalendarProbes(
            calendarProbeOf(grid, tenantIdOf(meta)),
            meta.maxCalendarProbes,
          ),
        }),
  };
  const found: number[] = [];
  let after = now.getTime();
  while (found.length < SHOWN) {
    const slot = await nextDueSlot(options, after);
    if (!isDueSlot(slot)) {
      if (found.length > 0) break;
      return noTimeOf(meta, slot);
    }
    found.push(slot.dueAt);
    after = slot.slotAt;
  }
  const isOwnCode = meta.calendar !== undefined && grid === undefined;
  return `next ${instants(found)}${isOwnCode ? " — before its calendar, which is asked when a slot comes due" : ""}`;
}

/** When each enabled schedule of the application fires next after `now`, by its name. */
export async function scheduleTimesOf(
  assembled: AssembledApplication,
  now: Date = systemClock.now(),
): Promise<ReadonlyMap<string, string>> {
  const times = new Map<string, string>();
  for (const meta of metasOf(assembled)) {
    if (!meta.enabled) continue;
    const text = await timesOf(meta, now).catch(
      (error: unknown) =>
        `its calendar failed: ${error instanceof Error ? error.message : "no reason given"}`,
    );
    times.set(meta.name, text);
  }
  return times;
}

const policiesOf = (one: DescribedSchedule): string => {
  const grace =
    one.misfirePolicy === ScheduleMisfirePolicy.FireLatestWithinGrace
      ? ` (${durationLabel(one.misfireGrace)})`
      : "";
  return [
    ...(one.calendar === undefined
      ? []
      : [`calendar ${one.calendar.name} (${one.calendar.whenNonWorking})`]),
    `overlap ${one.overlapPolicy}`,
    `misfire ${one.misfirePolicy}${grace}`,
  ].join(" · ");
};

/** The `schedules` block of the text; none for an application without one. */
export function scheduleLines(
  schedules: readonly DescribedSchedule[],
  times: ReadonlyMap<string, string> | undefined,
): string[] {
  if (schedules.length === 0) return [];
  return [
    "schedules",
    ...schedules.flatMap((one) => {
      const time = one.enabled ? times?.get(one.name) : "disabled: never fires";
      return [
        `  ${one.name}: ${one.cadence} → ${one.workflow} (${one.start}) · ${policiesOf(one)}`,
        ...(time === undefined ? [] : [`    ${time}`]),
      ];
    }),
  ];
}
