import { walkerOf, type PauseCalendar } from "../calendar/calendar-call.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { ScheduleDefinition, ScheduleRecord } from "../infrastructure/schedule.repository.js";
import type { RawSlots } from "./raw-slots.js";
import { cadenceSpecOf, slotsOf, zoneOf } from "./schedule-cadence.js";
import { calendarProbeOf, nextDueSlot, type CalendarProbe } from "./schedule-calendar.js";
import { nextFireAtOf } from "./due-slots.js";
import { ScheduleTickDto } from "./schedule-tick.dto.js";
import type { EvaluationTime } from "./schedule-timeout.js";
import type { ScheduleMeta, ScheduleTick } from "./schedule.decorator.js";

/** A `@Schedule` of this build as the scheduler runs it (#1615): its slots, its calendar, its input, its row in the store. */
export interface DeclaredSchedule {
  readonly meta: ScheduleMeta;
  readonly workflow: string;
  readonly slots: RawSlots;
  /** The calendar, each question of it inside the evaluation's time; none without one. */
  calendarIn(time: Pick<EvaluationTime, "run">): CalendarProbe | undefined;
  /** What the run of a slot starts with. */
  inputOf(tick: ScheduleTick): Promise<unknown>;
  /** What it says to the store, its next slot counted from `now`. */
  definitionAt(now: Date, time: Pick<EvaluationTime, "run">): Promise<ScheduleDefinition>;
  /** The same with the next slot of the cadence alone, for when the calendar cannot be asked. */
  definitionBeforeCalendar(now: Date): ScheduleDefinition;
  /** Whether a row says what this build declares. */
  isAsStored(record: ScheduleRecord): boolean;
}

/** What the assembly and the container give of a schedule. */
export interface DeclaredScheduleSource {
  readonly meta: ScheduleMeta;
  readonly workflow: string;
  /** The name of its start, and the class of what the start takes. */
  readonly start: string;
  readonly startInput: unknown;
  readonly calendar: PauseCalendar | undefined;
  /** The schedule's own `buildInput`; none when the class has none. */
  readonly buildInput: ((tick: ScheduleTick) => unknown) | undefined;
}

/** The tenant a schedule's runs are of: its declared one, else the built-in. */
export const tenantIdOfSchedule = ({ tenant }: Pick<ScheduleMeta, "tenant">): string =>
  (tenant as { readonly tenantId?: string } | undefined)?.tenantId ?? DEFAULT_TENANT_ID;

const tickValuesOf = (tick: ScheduleTick): Record<string, string> => ({
  scheduleName: tick.scheduleName,
  scheduledFor: tick.scheduledFor.toISOString(),
  firedAt: tick.firedAt.toISOString(),
  timeZone: tick.timeZone,
});

/** The input a slot starts with: the declared one, the class's own, the tick for a start that takes it, else nothing. */
async function inputOf(source: DeclaredScheduleSource, tick: ScheduleTick): Promise<unknown> {
  const { meta, buildInput, startInput } = source;
  if (meta.input !== undefined) return meta.input;
  if (buildInput !== undefined) return buildInput(tick);
  return startInput === ScheduleTickDto ? tickValuesOf(tick) : {};
}

/** The probe of the calendar, its questions inside the evaluation's time; one that resolves a schedule is asked for it first. */
const probeIn = (
  { handler }: PauseCalendar,
  tenantId: string,
  time: Pick<EvaluationTime, "run">,
): CalendarProbe =>
  calendarProbeOf(
    {
      addWorkingTime: (request) =>
        time.run(async () => (await walkerOf(handler, request)).addWorkingTime(request)),
    },
    tenantId,
  );

export function declaredScheduleOf(source: DeclaredScheduleSource): DeclaredSchedule {
  const { meta, workflow, start, calendar } = source;
  const slots = slotsOf(meta);
  const tenantId = tenantIdOfSchedule(meta);
  const calendarIn = (time: Pick<EvaluationTime, "run">): CalendarProbe | undefined =>
    calendar === undefined ? undefined : probeIn(calendar, tenantId, time);
  const row = {
    ...{ schedule: meta.name, tenantId, workflow, start },
    ...{ cadence: cadenceSpecOf(meta), timeZone: zoneOf(meta) },
    ...{ overlapPolicy: meta.overlapPolicy, isEnabled: meta.enabled },
  };
  return {
    ...{ meta, workflow, slots, calendarIn },
    inputOf: (tick) => inputOf(source, tick),
    async definitionAt(now, time) {
      const probe = calendarIn(time);
      const next = await nextDueSlot(
        {
          slots,
          policy: meta.whenNonWorking,
          calendarSearchWindow: meta.calendarSearchWindow,
          ...(probe === undefined ? {} : { calendar: probe }),
        },
        now.getTime(),
      );
      const at = nextFireAtOf(next);
      return { ...row, nextFireAt: at === undefined ? undefined : new Date(at) };
    },
    definitionBeforeCalendar(now) {
      const at = slots.next(now.getTime());
      return { ...row, nextFireAt: at === undefined ? undefined : new Date(at) };
    },
    isAsStored: (record) =>
      Object.entries(row).every(([key, value]) => Reflect.get(record, key) === value),
  };
}
