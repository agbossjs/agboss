/**
 * #1615 (S9, ADR-0041): a `@Schedule`'s `buildInput(tick)` and a dynamic `@WorkingCalendar`'s
 * `addWorkingTime` / `resolveSchedule` run under the read-only runtime effect guard — a call on a
 * writing or outbound service is refused with `IdempotencyError.UnprotectedWrite` before the
 * service runs, on both the memory and SQLite stores, while a `reads` service works.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { guarded, statementOfToken } from "../../src/app/effect-guard.js";
import { IdempotencyError } from "../../src/core/error-families/effect-errors.js";
import {
  Injectable,
  Schedule,
  Weekday,
  WorkingCalendar,
  WorkingWeek,
  type ScheduleTick,
  type WorkingCalendarContext,
  type WorkingCalendarHandler,
  type WorkingScheduleResolver,
} from "../../src/index.js";
import { declaredScheduleOf } from "../../src/schedules/declared-schedule.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  EVERY_FIVE,
  pass,
  ranSlots,
  resetRuns,
  runs,
  scheduledApplication,
  SlotStart,
} from "./fixtures/firing.application.js";

const calls = { db: [] as string[], outbound: [] as string[], reads: [] as string[] };

const resetCalls = (): void => {
  calls.db = [];
  calls.outbound = [];
  calls.reads = [];
};

beforeEach(() => {
  resetRuns();
  resetLogged();
  resetCalls();
});
afterEach(resetRuns);

const WORKERS = {
  storage: "listed" as const,
  instances: [{ role: ExecutionRole.Worker }],
};

const OFFICE = WorkingWeek.of({
  timeZone: "UTC",
  days: [
    Weekday.Monday,
    Weekday.Tuesday,
    Weekday.Wednesday,
    Weekday.Thursday,
    Weekday.Friday,
    Weekday.Saturday,
    Weekday.Sunday,
  ],
  hours: [{ from: "00:00", to: "23:59" }],
});

const started = (apps: readonly TestApp[]): Promise<unknown> =>
  Promise.all(apps.map((app) => app.ready()));

const messagesOf = (code: string): readonly string[] =>
  logged.filter((entry) => entry.code === code).map(({ message }) => message);

const tickPayload = (label: string, tick: ScheduleTick) => ({
  scheduleName: label,
  scheduledFor: tick.scheduledFor.toISOString(),
  firedAt: tick.firedAt.toISOString(),
  timeZone: tick.timeZone,
});

const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

@Injectable({ effect: "writes-db" })
class DbWriter {
  write(what: string): string {
    calls.db.push(what);
    return what;
  }
}

@Injectable({ effect: "writes-external" })
class OutboundClient {
  send(what: string): Promise<string> {
    calls.outbound.push(what);
    return Promise.resolve(what);
  }
}

@Injectable({ effect: "reads" })
class CatalogReader {
  label(): string {
    calls.reads.push("label");
    return "catalog";
  }
}

@Schedule({ ...EVERY_FIVE, name: "db-write-schedule", deps: [DbWriter] })
class DbWriteSchedule {
  constructor(private readonly db: DbWriter) {}

  buildInput(tick: ScheduleTick) {
    this.db.write(tick.scheduleName);
    return tickPayload("written", tick) as never;
  }
}

@Schedule({ ...EVERY_FIVE, name: "outbound-schedule", deps: [OutboundClient] })
class OutboundSchedule {
  constructor(private readonly outbound: OutboundClient) {}

  async buildInput(tick: ScheduleTick) {
    await Promise.resolve();
    await this.outbound.send(tick.scheduleName);
    return tickPayload("sent", tick) as never;
  }
}

@WorkingCalendar({ name: "writing-add-calendar", deps: [DbWriter] })
class WritingAddCalendar implements WorkingCalendarHandler {
  constructor(private readonly db: DbWriter) {}

  addWorkingTime(request: WorkingCalendarContext): Date {
    this.db.write(request.tenantId);
    return new Date(request.from.getTime() + 1);
  }
}

@WorkingCalendar({ name: "writing-resolve-calendar", deps: [OutboundClient] })
class WritingResolveCalendar implements WorkingScheduleResolver {
  constructor(private readonly outbound: OutboundClient) {}

  async resolveSchedule(request: WorkingCalendarContext): Promise<WorkingCalendarHandler> {
    await Promise.resolve();
    await this.outbound.send(request.tenantId);
    return OFFICE;
  }
}

@WorkingCalendar({ name: "reading-resolve-calendar", deps: [CatalogReader] })
class ReadingResolveCalendar implements WorkingScheduleResolver {
  constructor(private readonly reader: CatalogReader) {}

  resolveSchedule(): WorkingCalendarHandler {
    this.reader.label();
    return OFFICE;
  }
}

@Schedule({ ...EVERY_FIVE, name: "writing-add-schedule", calendar: WritingAddCalendar })
class WritingAddSchedule {}

@Schedule({ ...EVERY_FIVE, name: "writing-resolve-schedule", calendar: WritingResolveCalendar })
class WritingResolveSchedule {}

@Schedule({
  ...EVERY_FIVE,
  name: "reading-schedule",
  calendar: ReadingResolveCalendar,
  deps: [CatalogReader],
})
class ReadingSchedule {
  constructor(private readonly reader: CatalogReader) {}

  buildInput(tick: ScheduleTick) {
    return tickPayload(this.reader.label(), tick) as never;
  }
}

for (const on of ["memory", "sqlite"] as const)
  describe(`#1615 (S9): read-only effect guard on schedules and dynamic calendars (${on})`, () => {
    const appWith = (schedules: readonly (new (...args: never[]) => unknown)[]) =>
      scheduledApplication(on, schedules, [
        DbWriter,
        OutboundClient,
        CatalogReader,
        WritingAddCalendar,
        WritingResolveCalendar,
        ReadingResolveCalendar,
        RecordingLogger,
      ]);

    testWith(appWith([DbWriteSchedule]), WORKERS)(
      "refuses a guarded writes-db call in buildInput on both scheduled firing and triggerScheduleNow",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(5) + seconds(10));

        expect(calls.db).toEqual([]);
        expect(ranSlots()).toEqual([]);
        expect(
          messagesOf("schedule.evaluation-failed").some((message) =>
            message.includes(
              "db-write-schedule called DbWriter (writes-db) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);

        const app = definedOf(apps[0], "the test runs one worker");
        const error = await refusalOf(app.triggerScheduleNow("db-write-schedule", {}));
        expect(error).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
        expect(error).toMatchObject({
          code: "idempotency.unprotected-write",
          component: "db-write-schedule",
          service: "DbWriter",
          effect: "writes-db",
          scope: "body",
        });
        expect(calls.db).toEqual([]);
      },
    );

    testWith(appWith([OutboundSchedule]), WORKERS)(
      "refuses a guarded writes-external call in async buildInput after await",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(5) + seconds(10));

        expect(calls.outbound).toEqual([]);
        expect(ranSlots()).toEqual([]);
        expect(
          messagesOf("schedule.evaluation-failed").some((message) =>
            message.includes(
              "outbound-schedule called OutboundClient (writes-external) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);

        const app = definedOf(apps[0], "the test runs one worker");
        const error = await refusalOf(app.triggerScheduleNow("outbound-schedule", {}));
        expect(error).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
        expect(error).toMatchObject({
          code: "idempotency.unprotected-write",
          component: "outbound-schedule",
          service: "OutboundClient",
          effect: "writes-external",
          scope: "body",
        });
        expect(calls.outbound).toEqual([]);
      },
    );

    testWith(appWith([WritingAddSchedule]), WORKERS)(
      "refuses a guarded writes-db call in a dynamic WorkingCalendar.addWorkingTime",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(5) + seconds(10));

        expect(calls.db).toEqual([]);
        expect(ranSlots()).toEqual([]);
        expect(
          messagesOf("schedule.calendar-failed").some((message) =>
            message.includes(
              "writing-add-calendar called DbWriter (writes-db) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);
        expect(
          messagesOf("schedule.evaluation-failed").some((message) =>
            message.includes(
              "writing-add-calendar called DbWriter (writes-db) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);
      },
    );

    testWith(appWith([WritingResolveSchedule]), WORKERS)(
      "refuses a guarded writes-external call in async WorkingCalendar.resolveSchedule after await",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(5) + seconds(10));

        expect(calls.outbound).toEqual([]);
        expect(ranSlots()).toEqual([]);
        expect(
          messagesOf("schedule.calendar-failed").some((message) =>
            message.includes(
              "writing-resolve-calendar called OutboundClient (writes-external) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);
        expect(
          messagesOf("schedule.evaluation-failed").some((message) =>
            message.includes(
              "writing-resolve-calendar called OutboundClient (writes-external) in its own body: a read-only step reads only",
            ),
          ),
        ).toBe(true);
      },
    );

    testWith(appWith([ReadingSchedule]), WORKERS)(
      "allows reads dependencies in both buildInput and a dynamic WorkingCalendar",
      async ({ apps, clock }) => {
        await started(apps);
        await pass(clock, minutes(5) + seconds(30));

        expect(ranSlots()).toEqual(["2026-01-05T09:05:00.000Z"]);
        expect(runs.began.map(({ schedule }) => schedule)).toEqual(["catalog"]);
        expect(calls.reads.length).toBeGreaterThanOrEqual(2);
      },
    );
  });

describe("#1615 (S9): declaredScheduleOf throws IdempotencyError.UnprotectedWrite directly", () => {
  const time = { run: <T>(work: () => Promise<T> | T): Promise<T> => Promise.resolve().then(work) };

  const baseMeta = {
    name: "direct-schedule",
    every: minutes(5),
    start: SlotStart,
    whenNonWorking: "skip" as const,
    overlapPolicy: "skip" as const,
    misfirePolicy: "fire-latest-within-grace" as const,
    misfireGrace: minutes(15),
    calendarSearchWindow: minutes(60),
    maxCalendarProbes: 10,
    enabled: true,
    timeout: seconds(15),
    deps: [],
  };

  it("throws typed UnprotectedWrite for buildInput", async () => {
    const db = guarded(new DbWriter(), DbWriter, statementOfToken(DbWriter));
    const declared = declaredScheduleOf({
      meta: baseMeta as never,
      workflow: "slot-workflow",
      start: "slot-workflow-start",
      startInput: undefined,
      calendar: undefined,
      buildInput: () => db.write("direct"),
    });

    const error = await refusalOf(
      declared.inputOf({
        scheduleName: "direct-schedule",
        scheduledFor: new Date("2026-01-05T09:05:00.000Z"),
        firedAt: new Date("2026-01-05T09:05:00.000Z"),
        timeZone: "UTC",
        isBufferedCatchUp: false,
        isManual: false,
      }),
    );

    expect(error).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(error).toMatchObject({
      code: "idempotency.unprotected-write",
      component: "direct-schedule",
      service: "DbWriter",
      effect: "writes-db",
    });
    expect(calls.db).toEqual([]);
  });

  it("throws typed UnprotectedWrite for calendar addWorkingTime and resolveSchedule", async () => {
    const db = guarded(new DbWriter(), DbWriter, statementOfToken(DbWriter));
    const outbound = guarded(
      new OutboundClient(),
      OutboundClient,
      statementOfToken(OutboundClient),
    );

    const addDeclared = declaredScheduleOf({
      meta: baseMeta as never,
      workflow: "slot-workflow",
      start: "slot-workflow-start",
      startInput: undefined,
      calendar: { name: "writing-add-calendar", handler: new WritingAddCalendar(db) },
      buildInput: undefined,
    });
    const resolveDeclared = declaredScheduleOf({
      meta: baseMeta as never,
      workflow: "slot-workflow",
      start: "slot-workflow-start",
      startInput: undefined,
      calendar: {
        name: "writing-resolve-calendar",
        handler: new WritingResolveCalendar(outbound) as unknown as WorkingCalendarHandler,
      },
      buildInput: undefined,
    });

    const addError = await refusalOf(
      addDeclared.definitionAt(new Date("2026-01-05T09:00:00.000Z"), time),
    );
    expect(addError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(addError).toMatchObject({
      code: "idempotency.unprotected-write",
      component: "writing-add-calendar",
      service: "DbWriter",
      effect: "writes-db",
    });

    const resolveError = await refusalOf(
      resolveDeclared.definitionAt(new Date("2026-01-05T09:00:00.000Z"), time),
    );
    expect(resolveError).toBeInstanceOf(IdempotencyError.UnprotectedWrite);
    expect(resolveError).toMatchObject({
      code: "idempotency.unprotected-write",
      component: "writing-resolve-calendar",
      service: "OutboundClient",
      effect: "writes-external",
    });
    expect(calls.db).toEqual([]);
    expect(calls.outbound).toEqual([]);
  });
});
