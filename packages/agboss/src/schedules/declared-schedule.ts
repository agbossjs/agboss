import { inComponent } from "../app/effect-guard.js";
import { walkerOf, type PauseCalendar } from "../calendar/calendar-call.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import { calendarNameOf } from "../calendar/calendar-source.js";
import type { ScheduleDefinition, ScheduleRecord } from "../infrastructure/schedule.repository.js";
import type { RawSlots } from "./raw-slots.js";
import { cadenceSpecOf, slotsOf, zoneOf } from "./schedule-cadence.js";
import { calendarProbeOf, CalendarProbes, type CalendarProbe } from "./calendar-probes.js";
import { nextDueSlot, type NextDueOptions, type NoDueSlot } from "./schedule-calendar.js";
import { plannedNextOf, storedNext } from "./schedule-next.js";
import { ScheduleTickDto } from "./schedule-tick.dto.js";
import type { EvaluationTime } from "./schedule-timeout.js";
import type { ScheduleMeta, ScheduleTick } from "./schedule.decorator.js";

/** A `@Schedule` of this build as the scheduler runs it (#1615): its slots, its calendar, its input, its row in the store. */
export interface DeclaredSchedule {
  readonly meta: ScheduleMeta;
  readonly workflow: string;
  readonly slots: RawSlots;
  /** What a search of its slots is made of, for one evaluation: each question to the calendar inside its time, and counted. */
  searchIn(time: Pick<EvaluationTime, "run">): NextDueOptions;
  /** What the run of a slot starts with. */
  inputOf(tick: ScheduleTick): Promise<unknown>;
  /** What it says to the store, its next slot counted from `now`; `dormant`: why it has none. */
  definitionAt(now: Date, time: Pick<EvaluationTime, "run">): Promise<DeclaredDefinition>;
  /** The same with the next slot of the cadence alone, for when the calendar cannot be asked. */
  definitionBeforeCalendar(now: Date): ScheduleDefinition;
  /** Whether a row says what this build declares. */
  isAsStored(record: ScheduleRecord): boolean;
}

export interface DeclaredDefinition {
  readonly definition: ScheduleDefinition;
  readonly dormant?: NoDueSlot | undefined;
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
  if (buildInput !== undefined) return inComponent(meta.name, "read-only", () => buildInput(tick));
  return startInput === ScheduleTickDto ? tickValuesOf(tick) : {};
}

/** The probe of the calendar, its questions inside the evaluation's time; one that resolves a schedule is asked for it first. */
const probeIn = (
  { name, handler }: PauseCalendar,
  tenantId: string,
  time: Pick<EvaluationTime, "run">,
): CalendarProbe =>
  calendarProbeOf(
    {
      addWorkingTime: (request) =>
        time.run(() =>
          inComponent(name, "read-only", async () =>
            (await walkerOf(handler, request)).addWorkingTime(request),
          ),
        ),
    },
    tenantId,
  );

/** What the calendar lets through, as one text: a change of it takes the next slot anew. */
const calendarSpecOf = ({
  calendar,
  whenNonWorking,
  calendarSearchWindow,
}: ScheduleMeta): string =>
  calendar === undefined
    ? "none"
    : `${calendarNameOf(calendar)}, ${whenNonWorking}, within ${String(calendarSearchWindow)} ms`;

export function declaredScheduleOf(source: DeclaredScheduleSource): DeclaredSchedule {
  const { meta, workflow, start, calendar } = source;
  const slots = slotsOf(meta);
  const tenantId = tenantIdOfSchedule(meta);
  const searchIn = (time: Pick<EvaluationTime, "run">): NextDueOptions => ({
    ...{ slots, policy: meta.whenNonWorking, calendarSearchWindow: meta.calendarSearchWindow },
    ...(calendar === undefined
      ? {}
      : {
          calendar: new CalendarProbes(probeIn(calendar, tenantId, time), meta.maxCalendarProbes),
        }),
  });
  const row = {
    ...{ schedule: meta.name, tenantId, workflow, start },
    ...{ cadence: cadenceSpecOf(meta), timeZone: zoneOf(meta), calendar: calendarSpecOf(meta) },
    ...{ overlapPolicy: meta.overlapPolicy, isEnabled: meta.enabled },
  };
  return {
    ...{ meta, workflow, slots, searchIn },
    inputOf: (tick) => inputOf(source, tick),
    async definitionAt(now, time) {
      const at = now.getTime();
      const next = await nextDueSlot(searchIn(time), at);
      return {
        definition: { ...row, ...storedNext(plannedNextOf(next, at)) },
        ...("none" in next ? { dormant: next } : {}),
      };
    },
    definitionBeforeCalendar(now) {
      const at = slots.next(now.getTime());
      return { ...row, ...storedNext({ nextFireAt: at, nextSlotAt: at }) };
    },
    isAsStored: (record) =>
      Object.entries(row).every(([key, value]) => Reflect.get(record, key) === value),
  };
}
