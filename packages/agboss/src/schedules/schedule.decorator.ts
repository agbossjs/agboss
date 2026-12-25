import type { WorkingCalendarSource } from "../calendar/working-calendar.js";
import { SCHEDULE_KEYS } from "../components/decorator-options.js";
import type { Class, ResolvedAll, Token } from "../components/injection.js";
import { componentOf, recordComponent } from "../components/metadata.js";
import { recordOptionKeys } from "../components/option-keys.js";
import type { ContextValues, TenantValues } from "../flow/context/context-values.js";
import type { ExecutionInputOf, StartTenantOf } from "../flow/generated-types.js";
import { resolvedName } from "../flow/names.js";
import type { Milliseconds } from "../units/index.js";
import {
  DEFAULT_CALENDAR_SEARCH_WINDOW,
  DEFAULT_MAX_CALENDAR_PROBES,
  DEFAULT_MISFIRE_GRACE,
  DEFAULT_SCHEDULE_TIMEOUT,
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "./schedule-policies.js";

/**
 * `@Schedule` (#1615): a recurring start of a workflow, listed in `@Application({ schedules })`. The class is empty, or has
 * `buildInput(tick)`, which reads (never writes) what the run starts with.
 */

/** The slot a schedule fires for, as `buildInput` sees it. */
export interface ScheduleTick {
  readonly scheduleName: string;
  /** The slot itself: what the cadence says, whenever the run really starts. */
  readonly scheduledFor: Date;
  readonly firedAt: Date;
  /** The zone the cadence is read in; `UTC` for an interval that names none. */
  readonly timeZone: string;
  /** Whether the slot waited for the previous execution to end (`ScheduleOverlapPolicy.BufferOne`). */
  readonly isBufferedCatchUp: boolean;
  /** Whether an operator started the run (`app.triggerScheduleNow`): it is of no slot, and `scheduledFor` is `firedAt`. */
  readonly isManual: boolean;
}

/** When a schedule fires: a 5-field cron in a time zone, or an interval counted from 1970-01-01T00:00Z. */
export type ScheduleCadence =
  | { readonly cron: string; readonly timeZone: string; readonly every?: never }
  | { readonly every: Milliseconds; readonly timeZone?: string; readonly cron?: never };

/** The tenant of a start's application: its declared `tenantContext`'s values, else the built-in ones. */
export type ScheduleTenantOf<TInstance> = [StartTenantOf<TInstance>] extends [never]
  ? TenantValues
  : ContextValues<StartTenantOf<TInstance>>;

/** `@Schedule` options. */
export type ScheduleOptions<
  TStart extends Class = Class,
  TDeps extends readonly Token[] = readonly Token[],
> = ScheduleCadence & {
  /** Kebab-case, ends with `-schedule`, unique in the application: the key its state is kept under. */
  readonly name: string;
  readonly description?: string;
  /** The `@WorkflowStart` a slot starts: one of the application's workflows. */
  readonly start: TStart;
  /** The same input for every slot. Left out: the class's `buildInput(tick)`, or a start that takes `ScheduleTickDto` or requires nothing. */
  readonly input?: ExecutionInputOf<InstanceType<TStart>>;
  /** Whose runs they are; required when the application declares a `tenantContext`. */
  readonly tenant?: ScheduleTenantOf<InstanceType<TStart>>;
  /** The working time its slots must fall in. */
  readonly calendar?: WorkingCalendarSource;
  /** What to do with a slot outside the calendar's working time; `ScheduleCalendarPolicy.Skip` when left out. */
  readonly whenNonWorking?: ScheduleCalendarPolicy;
  /**
   * How far past a slot the calendar closes an open one is looked for (default `days(366)`). A schedule with none is
   * dormant: it is looked at again after a change of the schedule or its calendar, or a resume.
   */
  readonly calendarSearchWindow?: Milliseconds;
  /**
   * How often one evaluation may ask the calendar, a whole number from 1 (default 1,000). A search that needs more keeps its
   * place and goes on at the next evaluation.
   */
  readonly maxCalendarProbes?: number;
  /** What to do with a slot that comes due while the previous execution is not over; `ScheduleOverlapPolicy.Skip` when left out. */
  readonly overlapPolicy?: ScheduleOverlapPolicy;
  /** What to do with slots missed in an outage; `ScheduleMisfirePolicy.FireLatestWithinGrace` when left out. */
  readonly misfirePolicy?: ScheduleMisfirePolicy;
  /** How late a slot may still fire (default `minutes(15)`, at least `seconds(10)`). */
  readonly misfireGrace?: Milliseconds;
  /** `false`: listed, never fired (default `true`); usually set by a profile's `schedules` shelf. */
  readonly enabled?: boolean;
  /** How long the calendar and `buildInput` may take for one slot (default `seconds(15)`, at most 24 hours). */
  readonly timeout?: Milliseconds;
  /** The constructor's dependencies, in order (compiler-checked), injected by the container; none of them writes. */
  readonly deps?: TDeps;
};

/** What a `@Schedule` class that makes its own input implements. */
export interface ScheduleInputBuilder<TStart extends Class> {
  /** The input of the run for a slot: reads only (`[effect.read-only-kind]`), and may be called again for the same slot. */
  buildInput(
    tick: ScheduleTick,
  ): ExecutionInputOf<InstanceType<TStart>> | Promise<ExecutionInputOf<InstanceType<TStart>>>;
}

/** What `@Schedule` records about a class: its options with the defaults filled in. */
export interface ScheduleMeta {
  readonly name: string;
  readonly description?: string;
  readonly start: Class;
  readonly cron?: string | undefined;
  readonly every?: Milliseconds | undefined;
  readonly timeZone?: string | undefined;
  readonly input?: unknown;
  readonly tenant?: unknown;
  readonly calendar?: WorkingCalendarSource;
  readonly whenNonWorking: ScheduleCalendarPolicy;
  readonly calendarSearchWindow: Milliseconds;
  readonly maxCalendarProbes: number;
  readonly overlapPolicy: ScheduleOverlapPolicy;
  readonly misfirePolicy: ScheduleMisfirePolicy;
  readonly misfireGrace: Milliseconds;
  readonly enabled: boolean;
  readonly timeout: Milliseconds;
  readonly deps: readonly Token[];
}

/** What a class under `@Schedule` may be: empty, or with a `buildInput` that gives the start's input. */
export type ScheduleClassOf<TStart extends Class> =
  ScheduleInputBuilder<TStart> | { readonly buildInput?: never };

const DEFAULTS = {
  whenNonWorking: ScheduleCalendarPolicy.Skip,
  calendarSearchWindow: DEFAULT_CALENDAR_SEARCH_WINDOW,
  maxCalendarProbes: DEFAULT_MAX_CALENDAR_PROBES,
  overlapPolicy: ScheduleOverlapPolicy.Skip,
  misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
  misfireGrace: DEFAULT_MISFIRE_GRACE,
  enabled: true,
  timeout: DEFAULT_SCHEDULE_TIMEOUT,
  deps: [],
} as const;

/** The options a class was given, those set to `undefined` left out so that a default is never hidden by one. */
function givenOf(options: ScheduleOptions): ScheduleOptions {
  const given = { ...options };
  for (const [key, value] of Object.entries(given))
    if (value === undefined) Reflect.deleteProperty(given, key);
  return given;
}

/**
 * A recurring start of a workflow: `@Schedule({ name, cron, timeZone, start })`, or `every` for an interval. Each slot
 * starts at most one root execution across every instance that shares the application's storage.
 */
export function Schedule<const TStart extends Class, const TDeps extends readonly Token[] = []>(
  options: ScheduleOptions<TStart, TDeps>,
) {
  return <TClass extends new (...args: ResolvedAll<TDeps>) => ScheduleClassOf<TStart>>(
    value: TClass,
  ): TClass => {
    recordOptionKeys(value, "Schedule", options, SCHEDULE_KEYS);
    const given = givenOf(options as ScheduleOptions);
    recordComponent(value, {
      kind: "schedule",
      meta: { ...DEFAULTS, ...given, name: resolvedName(given.name, value) },
    });
    return value;
  };
}

/** What `@Schedule` recorded on a class; `undefined` when it is not a schedule. */
export function scheduleOf(cls: Class): ScheduleMeta | undefined {
  const component = componentOf(cls);
  return component?.kind === "schedule" ? component.meta : undefined;
}

/** The listed classes the container creates: the decorated ones (the others fail the assembly's rules). */
export const decoratedSchedulesOf = (schedules: readonly Class[]): readonly Class[] =>
  schedules.filter((cls) => scheduleOf(cls) !== undefined);

/** Whether the class makes its own input. */
export const buildsInput = (cls: Class): boolean =>
  typeof Reflect.get(cls.prototype as object, "buildInput") === "function";
