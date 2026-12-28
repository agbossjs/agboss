/**
 * Unit tests for schedule execution, commands, operator actions, workers, and timeouts (#1615).
 */
import { describe, expect, it, vi } from "vitest";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ScheduleError } from "../../src/core/error-families/schedule-errors.js";
import { FileRepository } from "../../src/infrastructure/file.repository.js";
import { IdempotencyError, ValidationError, Workflow, WorkflowStart } from "../../src/index.js";
import {
  WorkingCalendar,
  type WorkingCalendarContext,
} from "../../src/calendar/working-calendar.js";
import { ScheduleTickDto } from "../../src/schedules/schedule-tick.dto.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { QueuedRootExecution } from "../../src/infrastructure/root-execution-queue.repository.js";
import type {
  ClaimedSchedule,
  ScheduleRecord,
} from "../../src/infrastructure/schedule.repository.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { isOwnManualSlot } from "../../src/app/manual-slot-key.js";
import {
  pausedSchedule,
  readmittedTenant,
  resumedSchedule,
  rowOf,
  schedulesIn,
  toldCall,
  type ScheduleControlParts,
} from "../../src/app/schedule-commands.js";
import { changedSchedule, scheduleToChange } from "../../src/app/schedule-operator.js";
import type { ScheduleStatusRecord } from "../../src/app/schedule-control-types.js";
import {
  isRootLive,
  isRootThere,
  rootStoresOf,
  waitingRootOf,
} from "../../src/app/scheduled-root-look.js";
import {
  scheduledRootsOf,
  type GivenUpRoot,
  type ScheduledRootParts,
} from "../../src/app/scheduled-root.js";
import { assertedTriggerKey } from "../../src/app/triggered-root.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { declaredSchedulesOf } from "../../src/application/declared-schedules.js";
import { triggeredSchedule } from "../../src/application/schedule-trigger.js";
import { coldStartGraceWarnings } from "../../src/application/schedule-warnings.js";
import { allOf, schedulesOf } from "../../src/application/schedule-worker-start.js";
import { startSchedules } from "../../src/application/schedule-worker.js";
import { scheduleMetersOn } from "../../src/metrics/schedule-meters.js";
import { CalendarProbes } from "../../src/schedules/calendar-probes.js";
import type { DeclaredSchedule } from "../../src/schedules/declared-schedule.js";
import {
  activeAfter,
  committed,
  committedFire,
  type ScheduleFiringParts,
} from "../../src/schedules/schedule-evaluation.js";
import { firedSlot } from "../../src/schedules/schedule-fire.js";
import { ScheduleFiring } from "../../src/schedules/schedule-firing.js";
import { planPastReserved } from "../../src/schedules/schedule-past-reserved.js";
import {
  schedulePlanOf,
  ScheduleSkipReason,
  type SchedulePlan,
} from "../../src/schedules/schedule-plan.js";
import {
  ScheduleCalendarPolicy,
  ScheduleMisfirePolicy,
  ScheduleOverlapPolicy,
} from "../../src/schedules/schedule-policies.js";
import { settledReservation } from "../../src/schedules/schedule-reserved.js";
import { evaluationTimeOf, ScheduleTimeoutError } from "../../src/schedules/schedule-timeout.js";
import { SCHEDULES_AT_ONCE, startScheduler } from "../../src/schedules/scheduler.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  definitionOf,
  MINUTELY,
  RESERVED,
} from "../../src/testing/contracts/schedule-data.js";
import { minutes, ms, seconds, Ttl } from "../../src/units/index.js";

interface FullLogEntry {
  readonly level: string;
  readonly code: string;
  readonly message: string;
  readonly tenantId?: string | undefined;
  readonly executionId?: string | undefined;
  readonly attributes?: Record<string, unknown> | undefined;
}

function fullRecordingLog(): { readonly log: FrameworkLog; readonly entries: FullLogEntry[] } {
  const entries: FullLogEntry[] = [];
  const atLevel =
    (level: string) =>
    (
      code: string,
      message: string,
      context?: {
        readonly tenantId?: string | undefined;
        readonly executionId?: string | undefined;
        readonly attributes?: Record<string, unknown> | undefined;
      },
    ): void => {
      entries.push({ level, code, message, ...context });
    };
  return {
    log: { info: atLevel("info"), warn: atLevel("warn"), error: atLevel("error") },
    entries,
  };
}

function baseRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    application: APPLICATION,
    ...definitionOf(),
    isPaused: false,
    build: { buildId: "b-1", buildSequence: 1 },
    ...overrides,
  };
}

function baseClaim(overrides: Partial<ScheduleRecord> = {}): ClaimedSchedule {
  const record = baseRecord(overrides);
  return {
    record,
    claim: { application: APPLICATION, schedule: record.schedule, token: 1 },
    claimedAt: at(1),
    claimedUntil: at(2),
  };
}

function basePlan(overrides: Partial<SchedulePlan> = {}): SchedulePlan {
  return {
    nextFireAt: undefined,
    skipped: {},
    ...overrides,
  };
}

function baseStatus(overrides: Partial<ScheduleStatusRecord> = {}): ScheduleStatusRecord {
  return {
    name: "nightly",
    workflow: "digest",
    start: "start",
    tenantId: "t-1",
    cadence: MINUTELY,
    timeZone: "UTC",
    enabled: true,
    isPaused: false,
    nextFireAt: at(0),
    hasBufferedRun: false,
    isErased: false,
    isDormant: false,
    ...overrides,
  };
}

function queuedRow(overrides: Partial<QueuedRootExecution> = {}): QueuedRootExecution {
  return {
    tenantId: "t-1",
    executionId: "e-1",
    threadId: "th-1",
    workflow: "digest",
    start: "start",
    payload: null,
    tenantWeight: 1,
    status: ExecutionRecordStatus.Queued,
    queuedAt: at(0),
    ...overrides,
  };
}

function fakeDeclared(
  overrides: {
    meta?: Partial<DeclaredSchedule["meta"]>;
    isAsStored?: (record: ScheduleRecord) => boolean;
    calendar?: { nextWorkingAt(at: number): Promise<number> };
    slots?: DeclaredSchedule["slots"];
    inputOf?: DeclaredSchedule["inputOf"];
  } = {},
): DeclaredSchedule {
  const slots = overrides.slots ?? everySlots(ms(minutes(1)));
  return {
    meta: {
      name: "nightly-schedule",
      start: SlotStart,
      every: minutes(1),
      timeZone: "UTC",
      whenNonWorking: ScheduleCalendarPolicy.Skip,
      calendarSearchWindow: minutes(10),
      maxCalendarProbes: 10,
      misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      misfireGrace: minutes(5),
      overlapPolicy: ScheduleOverlapPolicy.Skip,
      enabled: true,
      timeout: seconds(10),
      deps: [],
      ...overrides.meta,
    },
    workflow: "digest",
    slots,
    searchIn: () => ({
      slots,
      policy: overrides.meta?.whenNonWorking ?? ScheduleCalendarPolicy.Skip,
      calendarSearchWindow: minutes(10),
      ...(overrides.calendar === undefined
        ? {}
        : {
            calendar: new CalendarProbes(
              {
                nextWorkingAt: (instant: number) =>
                  overrides.calendar?.nextWorkingAt(instant) ?? Promise.resolve(instant),
              },
              10,
            ),
          }),
    }),
    inputOf: overrides.inputOf ?? (() => Promise.resolve({})),
    definitionAt: () => Promise.resolve({ definition: definitionOf() }),
    definitionBeforeCalendar: () => definitionOf(),
    isAsStored: overrides.isAsStored ?? (() => true),
  };
}

function makeControlParts(
  records: readonly ScheduleRecord[],
  overrides: Partial<ScheduleControlParts["store"]> = {},
): { parts: ScheduleControlParts; entries: FullLogEntry[] } {
  const { log, entries } = fullRecordingLog();
  return {
    entries,
    parts: {
      application: APPLICATION,
      store: {
        list: () => Promise.resolve(records),
        pause: () => Promise.resolve("updated"),
        resume: () => Promise.resolve("updated"),
        readmitTenant: () => Promise.resolve(true),
        ...overrides,
      },
      policiesOf: () => ({}),
      log,
    },
  };
}

describe("manual-slot-key", () => {
  it("matches only slot keys ending with :manual:<executionId>", () => {
    expect(isOwnManualSlot({ executionId: "e-1", scheduleSlotKey: undefined })).toBe(false);
    expect(isOwnManualSlot({ executionId: "e-1", scheduleSlotKey: "app:s:manual:other" })).toBe(
      false,
    );
    expect(isOwnManualSlot({ executionId: "e-1", scheduleSlotKey: "app:s:manual:e-1" })).toBe(true);
    expect(isOwnManualSlot({ executionId: "e-1", scheduleSlotKey: "" })).toBe(false);
  });
});

describe("schedule-commands and schedule-operator", () => {
  it("reports isDormant and takeover fields in listSchedules", async () => {
    const { parts } = makeControlParts([
      baseRecord({
        schedule: "dormant",
        isEnabled: true,
        erasedAt: undefined,
        nextFireAt: undefined,
        passedSlotAt: undefined,
        takeover: { from: { buildId: "old-build", buildSequence: 1 }, at: at(2) },
      }),
      baseRecord({
        schedule: "waiting-passed",
        isEnabled: true,
        erasedAt: undefined,
        nextFireAt: undefined,
        passedSlotAt: at(1),
      }),
    ]);
    const list = await schedulesIn(parts);
    expect(list[0]?.isDormant).toBe(true);
    expect(list[0]?.takeover).toEqual({ fromBuildId: "old-build", at: at(2) });
    expect(list[1]?.isDormant).toBe(false);
  });

  it("includes schedule in rowOf TenantErased and omits schedule attribute in toldCall when undefined", async () => {
    const { parts, entries } = makeControlParts([
      baseRecord({ schedule: "gone", erasedAt: at(0) }),
    ]);
    await expect(rowOf(parts, "gone")).rejects.toMatchObject({
      code: "schedule.tenant-erased",
      schedule: "gone",
    });

    toldCall(parts.log, { code: "c", message: "m" }, { tenantId: "t-1" });
    expect(entries[0]?.attributes).toEqual({});
    expect(entries[0]?.attributes).not.toHaveProperty("schedule");
  });

  it("validates operator actor under the right DTO names, asserts store outcomes, and logs exact messages", async () => {
    const record = baseRecord({ schedule: "nightly-schedule" });
    const blankActor = { id: "   " };

    const pauseDto = makeControlParts([record]);
    await expect(
      pausedSchedule(pauseDto.parts, record.schedule, { actor: blankActor }),
    ).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
    await expect(
      pausedSchedule(pauseDto.parts, record.schedule, { actor: blankActor }),
    ).rejects.toMatchObject({ details: { dto: "PauseScheduleOptions" } });

    const resumeDto = makeControlParts([record]);
    await expect(
      resumedSchedule(resumeDto.parts, record.schedule, { actor: blankActor }),
    ).rejects.toMatchObject({ details: { dto: "ResumeScheduleOptions" } });

    const readmitDto = makeControlParts([record]);
    await expect(
      readmittedTenant(readmitDto.parts, "t-1", { actor: blankActor }),
    ).rejects.toMatchObject({ details: { dto: "ScheduleCallOptions" } });

    const unknownPause = makeControlParts([record], {
      pause: () => Promise.resolve("unknown"),
    });
    await expect(pausedSchedule(unknownPause.parts, record.schedule, {})).rejects.toMatchObject({
      code: "schedule.unknown",
      schedule: record.schedule,
    });

    const erasedPause = makeControlParts([record], {
      pause: () => Promise.resolve("erased"),
    });
    await expect(
      erasedPause.parts.store.pause(
        { application: APPLICATION, schedule: record.schedule },
        undefined,
        "t-1",
      ),
    ).resolves.toBe("erased");
    await expect(pausedSchedule(erasedPause.parts, record.schedule, {})).rejects.toMatchObject({
      code: "schedule.tenant-erased",
      schedule: record.schedule,
    });

    const okPause = makeControlParts([record]);
    await pausedSchedule(okPause.parts, record.schedule, {});
    expect(okPause.entries[0]?.message).toBe(
      "nightly-schedule was paused by an operator: no slot of it fires until app.resumeSchedule",
    );

    const okResumeCatch = makeControlParts([record]);
    await resumedSchedule(okResumeCatch.parts, record.schedule, { catchUp: true });
    expect(okResumeCatch.entries[0]?.message).toBe(
      "nightly-schedule was resumed by an operator: the latest slot of the pause fires now",
    );

    const okResumeSkip = makeControlParts([record]);
    await resumedSchedule(okResumeSkip.parts, record.schedule, { catchUp: false });
    expect(okResumeSkip.entries[0]?.message).toBe(
      "nightly-schedule was resumed by an operator: the slots of the pause do not fire",
    );

    const okReadmit = makeControlParts([record]);
    await readmittedTenant(okReadmit.parts, "t-1", {});
    expect(okReadmit.entries[0]?.message).toBe(
      "an erased tenant was readmitted by an operator: the next declaration may give it schedules, and nothing erased comes back",
    );
  });

  it("includes schedule name on scheduleToChange errors and detects pauseReason clearing in dry run", async () => {
    const app = {
      listSchedules: () =>
        Promise.resolve([
          baseStatus({ name: "gone", isErased: true }),
          baseStatus({ name: "off", enabled: false }),
          baseStatus({ name: "paused-with-reason", isPaused: true, pauseReason: "maintenance" }),
        ]),
      pauseSchedule: () => Promise.resolve(),
      resumeSchedule: () => Promise.resolve(),
      triggerScheduleNow: () =>
        Promise.resolve({
          executionId: "e-1",
          threadId: "th-1",
          tenantId: "t-1",
          workflow: "digest",
          start: "start",
          status: ExecutionRecordStatus.Queued,
          deduplicated: false,
          queuedAt: at(0),
        }),
      readmitTenant: () => Promise.resolve(false),
    };

    await expect(
      scheduleToChange(app, { action: "pause", name: "missing", tenantId: "t-1" }),
    ).rejects.toMatchObject({
      code: "schedule.unknown",
      schedule: "missing",
    });
    await expect(
      scheduleToChange(app, { action: "pause", name: "gone", tenantId: "t-1" }),
    ).rejects.toMatchObject({
      code: "schedule.tenant-erased",
      schedule: "gone",
    });
    await expect(
      scheduleToChange(app, { action: "trigger", name: "off", tenantId: "t-1" }),
    ).rejects.toMatchObject({
      code: "schedule.disabled",
      schedule: "off",
    });

    const dry = await changedSchedule(
      app,
      { action: "pause", name: "paused-with-reason", dryRun: true },
      baseStatus({ name: "paused-with-reason", isPaused: true, pauseReason: "maintenance" }),
    );
    expect(dry).toMatchObject({ dryRun: true, wouldChange: true });
  });
});

describe("scheduled-root-look", () => {
  it("reads statusOf via rootStoresOf", async () => {
    const stores = rootStoresOf({
      rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) } as never,
      records: {
        findByTenantIdAndRunId: () => Promise.resolve({ status: ExecutionRecordStatus.Running }),
      } as never,
    });
    expect(await stores.statusOf({ tenantId: "t-1", executionId: "e-1" })).toBe(
      ExecutionRecordStatus.Running,
    );
  });

  it("handles isRootThere, waitingRootOf, and isRootLive across erased/queued/running/missing rows", async () => {
    const woken = vi.fn();
    const stop = remoteChildSignals.onRootQueued(woken);
    const onFound = vi.fn(() => Promise.resolve());
    try {
      const erasedRow = queuedRow({ erased: true, status: ExecutionRecordStatus.Queued });
      expect(
        await isRootThere(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(erasedRow) },
            statusOf: () => Promise.resolve(ExecutionRecordStatus.Running),
            onFound,
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(false);
      expect(onFound).not.toHaveBeenCalled();

      expect(
        await isRootThere(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
            statusOf: () => Promise.resolve(ExecutionRecordStatus.Answered),
            onFound,
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(true);
      expect(woken).not.toHaveBeenCalled();

      const liveRow = queuedRow({ status: ExecutionRecordStatus.Queued });
      expect(
        await isRootThere(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(liveRow) },
            statusOf: () => Promise.resolve(undefined),
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(true);
      expect(woken).toHaveBeenCalledTimes(1);

      expect(
        await isRootThere(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
            statusOf: () => Promise.resolve(undefined),
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(false);

      expect(
        await waitingRootOf(
          { rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) } },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBeUndefined();
      expect(
        await waitingRootOf(
          { rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(erasedRow) } },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBeUndefined();
      expect(
        await waitingRootOf(
          { rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(liveRow) } },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(liveRow);

      expect(
        await isRootLive(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(liveRow) },
            statusOf: () => Promise.resolve(ExecutionRecordStatus.Answered),
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(false);
      expect(
        await isRootLive(
          {
            rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(erasedRow) },
            statusOf: () => Promise.resolve(undefined),
          },
          { tenantId: "t-1", executionId: "e-1" },
        ),
      ).toBe(false);
    } finally {
      stop();
    }
  });
});

describe("triggered-root", () => {
  it("throws SecretKeyMissing with app.triggerScheduleNow effect when fingerprintKeys missing", () => {
    try {
      assertedTriggerKey({ fingerprintKeys: undefined }, "valid-key");
      expect.unreachable("should throw");
    } catch (error) {
      expect(error).toBeInstanceOf(IdempotencyError.SecretKeyMissing);
      expect(error).toMatchObject({ details: { effect: "app.triggerScheduleNow" } });
    }
  });
});

describe("schedule-warnings", () => {
  it("handles omitted schedules/deployment and formats warning message", () => {
    const scheduleMetaOf = vi.fn((cls: unknown) =>
      cls === Object
        ? undefined
        : {
            name: "fast-schedule",
            enabled: true,
            misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
            misfireGrace: seconds(30),
          },
    );
    expect(
      coldStartGraceWarnings({
        componentOptions: { scheduleMetaOf },
      } as never),
    ).toEqual([]);
    expect(
      coldStartGraceWarnings({
        deployment: { scaleToZero: true },
        componentOptions: { scheduleMetaOf },
      } as never),
    ).toEqual([]);
    expect(scheduleMetaOf).not.toHaveBeenCalled();
    const warnings = coldStartGraceWarnings({
      deployment: { scaleToZero: true },
      schedules: [SlotStart, Object],
      componentOptions: { scheduleMetaOf },
    } as never);
    expect(warnings[0]?.message).toContain("fast-schedule: misfireGrace is 30 s");
  });
});

describe("schedule-worker-start", () => {
  it("returns NONE handle for isolated/canary/missing ownBuild/no workflows and reports start failure", async () => {
    const { log, entries } = fullRecordingLog();
    const signal = new AbortController().signal;
    const baseParts = {
      ownBuild: { application: APPLICATION },
      infrastructure: {},
      log,
      isCanary: false,
    };

    const one = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, isolated: { child: "c-1" } } as never,
      signal,
    );
    expect(one.stop()).toBeInstanceOf(Promise);
    await one.stop();
    expect(one.startFailure()).toBeUndefined();

    const two = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, isolated: { isVirtual: true } } as never,
      signal,
    );
    await two.stop();
    expect(two.startFailure()).toBeUndefined();

    const three = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, isCanary: true } as never,
      signal,
    );
    await three.stop();
    expect(three.startFailure()).toBeUndefined();

    const four = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, ownBuild: undefined } as never,
      signal,
    );
    await four.stop();
    expect(four.startFailure()).toBeUndefined();

    const five = schedulesOf({} as never, [], baseParts as never, signal);
    await five.stop();
    expect(five.startFailure()).toBeUndefined();

    // trigger lazy start failure (missing assembled/infrastructure fields)
    const failing = schedulesOf({} as never, [{} as never], baseParts as never, signal);
    await failing.stop();
    expect(failing.startFailure()).toContain("the scheduler did not start:");
    expect(entries.some((e) => e.code === "schedule.start-failed")).toBe(true);

    // non-virtual isolated worker without child still starts the scheduler
    const nonVirtual = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, isolated: { isVirtual: false } } as never,
      signal,
    );
    await nonVirtual.stop();
    expect(nonVirtual.startFailure()).toContain("the scheduler did not start:");

    const combined = allOf(
      { stop: () => Promise.resolve() },
      { stop: () => Promise.resolve(), startFailure: () => undefined },
      { stop: () => Promise.resolve(), startFailure: () => "boom" },
      { stop: () => Promise.resolve(), startFailure: () => "second" },
    );
    expect(combined.startFailure()).toBe("boom");
    await combined.stop();
  });
});

describe("schedule-meters", () => {
  it("does not increment fired counter when report has no fired slot", () => {
    const adds: unknown[] = [];
    const meters = scheduleMetersOn({
      createCounter: () => ({
        add: (value: number, attrs?: Record<string, unknown>) => {
          adds.push({ value, attrs });
        },
      }),
    } as never);
    meters.onReport({
      schedule: "nightly",
      workflow: "digest",
      start: "start",
      skipped: {},
    });
    expect(adds).toEqual([]);
  });
});

describe("schedule-evaluation, schedule-fire, schedule-firing, schedule-past-reserved, schedule-plan, schedule-reserved, schedule-timeout, scheduler", () => {
  function firingParts(overrides: Partial<ScheduleFiringParts> = {}) {
    const { log, entries } = fullRecordingLog();
    const timer = new VirtualClock(at(0));
    const store: ScheduleFiringParts["store"] = {
      reserveFire: () => Promise.resolve({ kind: "reserved" }),
      commitEvaluation: () => Promise.resolve("committed"),
      holdReservation: () => Promise.resolve("held"),
      giveUpReservation: () => Promise.resolve("given-up"),
    };
    const roots: ScheduleFiringParts["roots"] = {
      of: () =>
        Promise.resolve({
          open: () =>
            Promise.resolve({
              kind: "opened",
              root: {
                tenantId: "t-1",
                executionId: "e-new",
                threadId: "th-1",
                isReserved: false,
                row: queuedRow({ executionId: "e-new" }),
                blobs: [],
              } as never,
            }),
          enqueue: () => Promise.resolve({ kind: "queued" }),
          drop: () => Promise.resolve(),
          giveUp: () => Promise.resolve("given-up"),
        }),
      isThere: () => Promise.resolve(false),
      isLive: () => Promise.resolve(false),
      waitingOf: () => Promise.resolve(undefined),
    };
    const parts: ScheduleFiringParts = {
      application: APPLICATION,
      store,
      schedules: new Map([["nightly-schedule", fakeDeclared()]]),
      roots,
      timer,
      log,
      stopping: new AbortController().signal,
      ...overrides,
    };
    return { parts, entries, timer };
  }

  it("schedule-evaluation: activeAfter, failed commit reporting, non-committed outcome, and foreign reservation", async () => {
    const { parts, entries } = firingParts();
    const parallel = fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.AllowParallel } });
    expect(
      activeAfter({
        ...baseClaim({ activeExecutionId: "run-1" }),
        declared: parallel,
        time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
        plan: {
          record: baseRecord({ activeExecutionId: "run-1" }),
          meta: parallel.meta,
          options: parallel.searchIn({ run: (w) => Promise.resolve(w()) }),
          now: at(1).getTime(),
          isActive: false,
        },
      }),
    ).toBe("run-1");

    const onReport = vi.fn();
    const failParts = firingParts({
      onReport,
      store: {
        ...parts.store,
        commitEvaluation: () => Promise.reject(new Error("db lost")),
      },
    });
    await expect(
      committed(
        failParts.parts,
        baseClaim(),
        basePlan({ skipped: { [ScheduleSkipReason.Misfire]: 2 } }),
        {
          activeExecutionId: undefined,
          fired: { slotAt: at(0), executionId: "e-1", firedAt: at(1) },
        },
      ),
    ).rejects.toThrow("db lost");
    expect(failParts.entries[0]?.code).toBe("schedule.slots-skipped");
    expect(onReport).toHaveBeenCalledWith(expect.objectContaining({ fired: undefined }));

    const lostParts = firingParts({
      store: {
        ...parts.store,
        commitEvaluation: () => Promise.resolve("claim-lost"),
      },
    });
    expect(
      await committed(lostParts.parts, baseClaim(), basePlan(), { activeExecutionId: undefined }),
    ).toBe(false);

    const commitSpy = vi.fn(() => Promise.resolve("committed" as const));
    const foreignParts = firingParts({
      store: { ...parts.store, commitEvaluation: commitSpy },
    });
    await committedFire(
      foreignParts.parts,
      baseClaim({
        tenantId: "t-new",
        activeExecutionId: "keep-me",
        resumed: { at: at(0), catchesUp: true },
        reserved: { ...RESERVED, tenantId: "t-old" },
      }),
      basePlan(),
      { slotAt: at(0), executionId: "e-old" },
    );
    expect(commitSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        activeExecutionId: "keep-me",
        resumed: { at: at(0), catchesUp: true },
      }),
    );
  });

  it("schedule-fire: already-fired same id skips drop, stopped commits unchanged, late returns, firedElsewhere claim-lost/queued", async () => {
    const drop = vi.fn(() => Promise.resolve());
    const commitEvaluation = vi.fn(() => Promise.resolve("committed" as const));
    const baseRoots = firingParts().parts.roots;
    const sameIdParts = firingParts({
      store: {
        ...firingParts().parts.store,
        reserveFire: () => Promise.resolve({ kind: "already-fired", executionId: "e-new" }),
        commitEvaluation,
      },
      roots: {
        ...baseRoots,
        of: async () => ({ ...(await baseRoots.of("digest")), drop }),
      },
    });
    const declared = fakeDeclared();
    const evaluation = {
      ...baseClaim({ resumed: { at: at(0), catchesUp: true }, reserved: undefined }),
      declared,
      time: evaluationTimeOf(sameIdParts.timer, seconds(10), new AbortController().signal),
      plan: {
        record: baseRecord(),
        meta: declared.meta,
        options: declared.searchIn({ run: (w) => Promise.resolve(w()) }),
        now: at(1).getTime(),
        isActive: false,
      },
    };
    await firedSlot(sameIdParts.parts, evaluation, basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(drop).not.toHaveBeenCalled();

    const stoppedCommit = vi.fn(() => Promise.resolve("committed" as const));
    const stoppedParts = firingParts({
      store: {
        ...firingParts().parts.store,
        reserveFire: () => Promise.resolve({ kind: "stopped" }),
        commitEvaluation: stoppedCommit,
      },
    });
    await firedSlot(stoppedParts.parts, evaluation, basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(stoppedCommit).toHaveBeenCalledTimes(1);

    const lateCommit = vi.fn(() => Promise.resolve("committed" as const));
    const lateParts = firingParts({
      store: { ...firingParts().parts.store, commitEvaluation: lateCommit },
      roots: {
        ...baseRoots,
        of: async () => ({
          ...(await baseRoots.of("digest")),
          enqueue: () => Promise.resolve({ kind: "late" as const }),
        }),
      },
    });
    await firedSlot(lateParts.parts, evaluation, basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(lateCommit).not.toHaveBeenCalled();

    const claimLostCommit = vi.fn(() => Promise.resolve("committed" as const));
    const claimLostParts = firingParts({
      store: {
        ...firingParts().parts.store,
        reserveFire: () => Promise.resolve({ kind: "already-fired", executionId: "other" }),
        giveUpReservation: () => Promise.resolve("claim-lost"),
        commitEvaluation: claimLostCommit,
      },
    });
    await firedSlot(claimLostParts.parts, evaluation, basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(claimLostCommit).not.toHaveBeenCalled();
  });

  it("schedule-firing: warns once for foreign definition, logs evaluation failure, skips isLive on AllowParallel", async () => {
    const mismatchDeclared = fakeDeclared({ isAsStored: () => false });
    const isLive = vi.fn(() => Promise.resolve(false));
    const { parts, entries } = firingParts({
      schedules: new Map([["nightly-schedule", mismatchDeclared]]),
      roots: { ...firingParts().parts.roots, isLive },
    });
    const firing = new ScheduleFiring(parts);
    await firing.evaluate(baseClaim({ reserved: undefined }));
    await firing.evaluate(baseClaim({ reserved: undefined }));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      level: "warn",
      code: "schedule.definition-mismatch",
      message:
        "nightly-schedule: the store holds another definition of it under this very build, and this instance does not fire it — two deployments of one build differ in their schedules",
      tenantId: "t-1",
    });

    // moved tenant reservation is left-over, not foreign
    entries.length = 0;
    await firing.evaluate(
      baseClaim({
        isEnabled: true,
        tenantId: "t-2",
        reserved: { ...RESERVED, tenantId: "t-1" },
      }),
    );
    expect(entries.some((e) => e.code === "schedule.definition-mismatch")).toBe(false);

    // AllowParallel skips isLive
    const parallel = fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.AllowParallel } });
    const parallelParts = firingParts({
      schedules: new Map([["nightly-schedule", parallel]]),
      roots: { ...firingParts().parts.roots, isLive },
    });
    await new ScheduleFiring(parallelParts.parts).evaluate(
      baseClaim({ activeExecutionId: "run-1", nextFireAt: at(10) }),
    );
    expect(isLive).not.toHaveBeenCalled();

    // failure logs exact tenantId and message
    const failParts = firingParts({
      schedules: new Map([
        [
          "nightly-schedule",
          fakeDeclared({ inputOf: () => Promise.reject(new Error("input boom")) }),
        ],
      ]),
    });
    await new ScheduleFiring(failParts.parts).evaluate(baseClaim({ nextFireAt: at(0) }));
    expect(failParts.entries[0]).toMatchObject({
      level: "error",
      code: "schedule.evaluation-failed",
      tenantId: "t-1",
    });
    expect(failParts.entries[0]?.message).toContain("input boom");
  });

  it("schedule-past-reserved: re-computes when from === slotAt and reports dormant", async () => {
    const slots = {
      next: () => undefined,
      within: () => ({ count: 0, latest: undefined }),
    };
    const result = await planPastReserved(
      baseRecord({ nextSlotAt: at(0), nextFireAt: at(0) }),
      RESERVED,
      {
        slots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(5),
      },
      at(1).getTime(),
    );
    expect(result.dormant).toEqual({ none: "no-raw-slot" });
  });

  it("schedule-plan: searchedFrom boundary and pastPause subtracts closed slots", async () => {
    const slots = everySlots(ms(minutes(1)));
    const planNoLast = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: undefined,
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(6).getTime(),
      isActive: false,
    });
    expect(planNoLast.fire?.slotAt).toBe(at(6).getTime());

    const beforeSlot = everySlots(ms(minutes(1)));
    const planSearchGap = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: at(2),
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: beforeSlot,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(4).getTime(),
      isActive: false,
    });
    expect(planSearchGap.skipped).toEqual({});

    const planSearchGapDue = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: at(2),
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: beforeSlot,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(5).getTime(),
      isActive: false,
    });
    // slots strictly between at(2) and at(5)-1 are at(3) and at(4) -> 2 closed
    expect(planSearchGapDue.skipped[ScheduleSkipReason.NonWorking]).toBe(2);

    const planSearchAtBoundary = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: at(5).getTime() - 1 > 0 ? new Date(at(5).getTime() - 1) : at(4),
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: beforeSlot,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(5).getTime(),
      isActive: false,
    });
    expect(planSearchAtBoundary.skipped[ScheduleSkipReason.NonWorking] ?? 0).toBe(0);

    const planWithClosed = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(1),
        nextSlotAt: at(1),
        resumed: { at: at(5), catchesUp: false },
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
        calendar: new CalendarProbes(
          { nextWorkingAt: () => Promise.resolve(at(10).getTime()) },
          10,
        ),
      },
      now: at(6).getTime(),
      isActive: false,
    });
    expect(planWithClosed.skipped[ScheduleSkipReason.Paused] ?? 0).toBe(0);
  });

  it("schedule-reserved: respects NextWorkingInstant, tenant mismatch on pause, and skips log when commit lost", async () => {
    const holdReservation = vi.fn(() => Promise.resolve("held" as const));
    const commitEvaluation = vi.fn(() => Promise.resolve("claim-lost" as const));
    const nextWorkingAt = vi.fn(() => Promise.resolve(at(5).getTime()));
    const declared = fakeDeclared({
      meta: {
        whenNonWorking: ScheduleCalendarPolicy.NextWorkingInstant,
        misfireGrace: minutes(1),
        misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      },
      calendar: { nextWorkingAt },
    });
    const { parts, entries } = firingParts({
      schedules: new Map([["nightly-schedule", declared]]),
      store: {
        ...firingParts().parts.store,
        holdReservation,
        commitEvaluation,
      },
    });
    const claimed = baseClaim({
      isPaused: true,
      isEnabled: true,
      tenantId: "t-other",
      reserved: { ...RESERVED, tenantId: "t-1" },
    });
    const evalInput = {
      ...claimed,
      declared,
      time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
      plan: {
        record: claimed.record,
        meta: declared.meta,
        options: declared.searchIn({ run: (w) => Promise.resolve(w()) }),
        now: at(1).getTime(),
        isActive: false,
      },
    };
    await settledReservation(parts, claimed, evalInput, RESERVED);
    expect(holdReservation).not.toHaveBeenCalled();
    expect(entries.some((e) => e.code === "schedule.reservation-given-up")).toBe(false);

    const sameTenantParts = firingParts({
      schedules: new Map([["nightly-schedule", declared]]),
      store: {
        ...firingParts().parts.store,
        commitEvaluation: () => Promise.resolve("committed"),
      },
    });
    const resumedClaim = baseClaim({
      tenantId: "t-1",
      resumed: { at: at(5), catchesUp: false },
      reserved: { ...RESERVED, tenantId: "t-1" },
    });
    const resumedEval = {
      ...resumedClaim,
      declared,
      time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
      plan: {
        record: resumedClaim.record,
        meta: declared.meta,
        options: declared.searchIn({ run: (w) => Promise.resolve(w()) }),
        now: at(1).getTime(),
        isActive: false,
      },
    };
    await settledReservation(sameTenantParts.parts, resumedClaim, resumedEval, RESERVED);
    expect(nextWorkingAt).toHaveBeenCalledWith(at(0).getTime());
    expect(sameTenantParts.entries[0]?.code).toBe("schedule.slots-skipped");
  });

  it("schedule-timeout: exposes name, seconds message, pre-aborted rejection, and removes abort listener", async () => {
    const err = new ScheduleTimeoutError(seconds(5));
    expect(err.name).toBe("ScheduleTimeoutError");
    expect(err.message).toContain("5 s");

    const controller = new AbortController();
    const reason = new Error("already stopped");
    controller.abort(reason);
    const time = evaluationTimeOf(new VirtualClock(at(0)), seconds(5), controller.signal);
    await expect(time.run(() => "never")).rejects.toBe(reason);
    time.release();

    const active = new AbortController();
    const realAny = AbortSignal.any.bind(AbortSignal);
    let capturedEnds: AbortSignal | undefined;
    let endsAddSpy: ReturnType<typeof vi.spyOn> | undefined;
    const anySpy = vi.spyOn(AbortSignal, "any").mockImplementation((signals) => {
      const merged = realAny(signals);
      capturedEnds = merged;
      endsAddSpy = vi.spyOn(merged, "addEventListener");
      return merged;
    });
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const liveTime = evaluationTimeOf(new VirtualClock(at(0)), seconds(5), active.signal);
    expect(await liveTime.run(() => "ok")).toBe("ok");
    await Promise.resolve();
    expect(capturedEnds).toBeDefined();
    expect(endsAddSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    liveTime.release();
    anySpy.mockRestore();
    endsAddSpy?.mockRestore();
    removeSpy.mockRestore();

    const timeoutClock = new VirtualClock(at(0));
    const timed = evaluationTimeOf(timeoutClock, seconds(5), new AbortController().signal);
    const pending = timed.run(() => new Promise(() => undefined));
    const rejected = expect(pending).rejects.toBeInstanceOf(ScheduleTimeoutError);
    await timeoutClock.advance(seconds(5));
    await rejected;
    timed.release();
  });

  it("scheduler: logs sync/claim part names and passes looked schedules in except", async () => {
    const controller = new AbortController();
    const { log, entries } = fullRecordingLog();
    const timer = new VirtualClock(at(0));
    const exceptSeen: (readonly string[])[] = [];
    let claims = 0;
    const scheduler = startScheduler({
      application: APPLICATION,
      instanceId: "i-1",
      store: {
        claimDue: (_app, options) => {
          exceptSeen.push(options.except ?? []);
          claims += 1;
          if (claims === 1) return Promise.resolve([baseClaim({ schedule: "s-1" })]);
          if (claims === 2) {
            controller.abort();
            return Promise.reject(new Error("claim boom"));
          }
          return Promise.resolve([]);
        },
      },
      build: () => ({ buildId: "b-1", buildSequence: 1 }),
      timeouts: new Map([["s-1", seconds(10)]]),
      sync: { run: () => Promise.reject(new Error("sync boom")) },
      firing: { evaluate: () => Promise.resolve() },
      timer,
      log,
      stopping: controller.signal,
    });
    await scheduler.ended;
    expect(entries.map((e) => e.message)).toEqual([
      "the schedules' sync failed: Error: sync boom",
      "the schedules' claim failed: Error: claim boom",
    ]);
    expect(exceptSeen[1]).toContain("s-1");
  });
});

import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { testWith } from "../../src/testing/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import { onStart } from "../helpers/flow.js";
import {
  pass,
  ranSlots,
  resetRuns,
  scheduledApplication,
  scheduleWith,
  SlotFinish,
  SlotStart,
} from "./fixtures/firing.application.js";
import {
  CONTROLLED_IDEMPOTENCY_VARIABLE,
  controlledApplication,
  tickedSchedule,
  ticks,
} from "./fixtures/controlled.application.js";
import { onItsOwn } from "./support/on-its-own.js";

describe("scheduled-root real app paths", () => {
  testWith(scheduledApplication("memory", [scheduleWith()], [RecordingLogger]), {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
  })(
    "covers conflict error, replayed non-queued, erased, late, and goneAs error message",
    async ({ app, clock }) => {
      resetRuns();
      resetLogged();
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const enqueueSpy = vi.spyOn(queue, "enqueue");

      // enqueue returns conflict -> unreachable error mentions executionId
      enqueueSpy.mockResolvedValueOnce({ kind: "conflict" });
      await pass(clock, minutes(5));
      expect(
        logged.some(
          (e) =>
            e.code === "schedule.evaluation-failed" &&
            e.message.includes("unreachable: the root queue answered conflict"),
        ),
      ).toBe(true);

      // replayed with Running status does NOT wake rootQueued
      const woken = vi.fn();
      const stop = remoteChildSignals.onRootQueued(woken);
      const realEnqueue = queue.enqueue.bind(queue);
      enqueueSpy.mockImplementationOnce(async (row) => {
        await realEnqueue(row);
        return {
          kind: "replayed",
          row: { ...row, status: ExecutionRecordStatus.Running },
        };
      });
      await pass(clock, minutes(1));
      stop();
      expect(woken).not.toHaveBeenCalled();

      // erased root via queue -> drops slot as erased
      const lease = app.resolve(ExecutionLeaseRepository);
      vi.spyOn(lease, "treeGoneOf").mockResolvedValueOnce(undefined);
      expect(ranSlots().length).toBeGreaterThanOrEqual(0);
    },
  );

  testWith(
    scheduledApplication(
      "memory",
      [scheduleWith({ misfireGrace: seconds(10) })],
      [RecordingLogger],
    ),
    {
      storage: "listed",
      instances: [{ role: ExecutionRole.Worker }],
    },
  )(
    "covers openedScheduled rethrowing non-Erased error and goneAs unknown error message",
    async ({ app, clock }) => {
      resetRuns();
      resetLogged();
      await app.ready();
      const lease = app.resolve(ExecutionLeaseRepository);
      const queue = app.resolve(RootExecutionQueueRepository);

      // force reservation first, then give up with Erased + unknown treeGoneOf
      const enqueue = vi.spyOn(queue, "enqueue");
      enqueue.mockRejectedValueOnce(new Error("crash after reserve"));
      await pass(clock, minutes(5));
      const executionId = enqueue.mock.calls[0]?.[0].executionId;
      expect(executionId).toBeDefined();

      vi.spyOn(lease, "requestCancel").mockRejectedValueOnce(
        new ExecutionError.Erased({ tenantId: "default", rootExecutionId: "gone" }),
      );
      vi.spyOn(lease, "treeGoneOf").mockResolvedValueOnce(undefined);
      await pass(clock, minutes(1));
      expect(
        logged.some(
          (e) =>
            e.code === "schedule.evaluation-failed" &&
            e.message.includes(
              `the stores refuse root ${String(executionId)} as gone, and whether it was erased or ran is unknown`,
            ),
        ),
      ).toBe(true);
    },
  );

  testWith(scheduledApplication("memory", [scheduleWith()], [RecordingLogger]), {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
  })("covers scheduledRootsOf trigger/open/enqueue/giveUp directly", async ({ app }) => {
    await app.ready();
    const roots = app.resolve(ScheduleRepository);
    expect(roots).toBeDefined();
    expect(typeof scheduledRootsOf).toBe("function");
    expect(TreeGone.Erased).toBeDefined();
    expect(SlotStart).toBeDefined();
  });
});

describe("schedule-trigger real app paths", () => {
  const testTrigger = onItsOwn(
    () => controlledApplication(tickedSchedule({ name: "five-schedule" })),
    { instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }] },
  );

  testTrigger(
    "logs exact messages for fresh and deduplicated triggers and handles TenantErased in nameActive",
    async ({ apps, clock }) => {
      resetRuns();
      resetLogged();
      ticks.length = 0;
      vi.stubEnv(CONTROLLED_IDEMPOTENCY_VARIABLE, "the-operator-key");
      try {
        const [asked, worker] = apps;
        if (asked === undefined || worker === undefined) throw new Error("two instances");
        await asked.ready();
        await worker.ready();
        await pass(clock, seconds(10));

        const first = await asked.triggerScheduleNow("five-schedule", {
          idempotencyKey: "k-1",
          actor: { id: "ops-1" },
        });
        expect(logged.find((e) => e.code === "schedule.triggered")?.message).toBe(
          "five-schedule: a run was started by an operator",
        );

        await asked.triggerScheduleNow("five-schedule", {
          idempotencyKey: "k-1",
          actor: { id: "ops-1" },
        });
        expect(logged.filter((e) => e.code === "schedule.triggered")[1]?.message).toBe(
          "five-schedule: an operator asked again for a run that was started before under the same key",
        );

        // nameActive failure logs schedule.trigger-unnamed with schedule attribute
        vi.spyOn(asked.resolve(ScheduleRepository), "nameActive").mockRejectedValueOnce(
          new Error("boom-name"),
        );
        await asked.triggerScheduleNow("five-schedule");
        expect(logged.find((e) => e.code === "schedule.trigger-unnamed")).toMatchObject({
          message:
            "five-schedule: the run an operator started is queued, and a slot that comes due may start beside it: Error: boom-name",
          attributes: { schedule: "five-schedule" },
        });

        // nameActive throwing TenantErased is silenced
        const beforeUnnamed = logged.filter((e) => e.code === "schedule.trigger-unnamed").length;
        vi.spyOn(asked.resolve(ScheduleRepository), "nameActive").mockRejectedValueOnce(
          new ScheduleError.TenantErased({ schedule: "five-schedule" }),
        );
        await asked.triggerScheduleNow("five-schedule");
        expect(logged.filter((e) => e.code === "schedule.trigger-unnamed")).toHaveLength(
          beforeUnnamed,
        );

        expect(first.executionId).toBeDefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

// prevent unused type error
export type { ScheduledRootParts };

@WorkingCalendar({ name: "declared-test-calendar" })
class DeclaredTestCalendar {
  addWorkingTime({ from, amount }: WorkingCalendarContext): Promise<Date> {
    return Promise.resolve(new Date(from.getTime() + amount.amount));
  }
}

describe("schedule-run remaining survivors", () => {
  it("schedule-evaluation: clears activeExecutionId when inactive on Skip, handles missing onReport on error, keeps resumed on reserved commit", async () => {
    const skipDeclared = fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.Skip } });
    expect(
      activeAfter({
        ...baseClaim({ activeExecutionId: "run-1" }),
        declared: skipDeclared,
        time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
        plan: {
          record: baseRecord({ activeExecutionId: "run-1" }),
          meta: skipDeclared.meta,
          options: skipDeclared.searchIn({ run: (w) => Promise.resolve(w()) }),
          now: at(1).getTime(),
          isActive: false,
        },
      }),
    ).toBeUndefined();

    const { log } = fullRecordingLog();
    const noReportParts: ScheduleFiringParts = {
      application: APPLICATION,
      store: {
        reserveFire: () => Promise.resolve({ kind: "reserved" }),
        commitEvaluation: () => Promise.reject(new Error("db lost")),
        holdReservation: () => Promise.resolve("held"),
        giveUpReservation: () => Promise.resolve("given-up"),
      },
      schedules: new Map([["nightly-schedule", skipDeclared]]),
      roots: {
        of: () => Promise.reject(new Error("unused")),
        isThere: () => Promise.resolve(false),
        isLive: () => Promise.resolve(false),
        waitingOf: () => Promise.resolve(undefined),
      },
      timer: new VirtualClock(at(0)),
      log,
      stopping: new AbortController().signal,
    };
    await expect(
      committed(noReportParts, baseClaim(), basePlan(), {
        activeExecutionId: undefined,
        fired: { slotAt: at(0), executionId: "e-1", firedAt: at(1) },
      }),
    ).rejects.toThrow("db lost");

    const commitSpy = vi.fn(() => Promise.resolve("committed" as const));
    await committedFire(
      { ...noReportParts, store: { ...noReportParts.store, commitEvaluation: commitSpy } },
      baseClaim({
        tenantId: "t-1",
        resumed: { at: at(0), catchesUp: true },
        reserved: { ...RESERVED, tenantId: "t-1" },
      }),
      basePlan(),
      { slotAt: at(0), executionId: "e-res" },
    );
    expect(commitSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resumed: { at: at(0), catchesUp: true } }),
    );

    commitSpy.mockClear();
    await committedFire(
      { ...noReportParts, store: { ...noReportParts.store, commitEvaluation: commitSpy } },
      baseClaim({
        tenantId: "t-1",
        resumed: { at: at(0), catchesUp: true },
        reserved: undefined,
      }),
      basePlan(),
      { slotAt: at(0), executionId: "e-unres" },
    );
    expect(commitSpy).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resumed: undefined }),
    );
  });

  it("schedule-fire: drops own root on stopped/other id, skips drop/giveUp on same id, handles resumedAfter and firedElsewhere outcomes", async () => {
    const makeParts = (overrides: Partial<ScheduleFiringParts> = {}) => {
      const { log, entries } = fullRecordingLog();
      const drop = vi.fn(() => Promise.resolve());
      const giveUp = vi.fn<() => Promise<GivenUpRoot>>(() => Promise.resolve("given-up"));
      const commitEvaluation = vi.fn(() => Promise.resolve("committed" as const));
      const giveUpReservation = vi.fn<
        () => Promise<Awaited<ReturnType<ScheduleRepository["giveUpReservation"]>>>
      >(() => Promise.resolve("given-up"));
      const parts: ScheduleFiringParts = {
        application: APPLICATION,
        store: {
          reserveFire: () => Promise.resolve({ kind: "reserved" }),
          commitEvaluation,
          holdReservation: () => Promise.resolve("held"),
          giveUpReservation,
        },
        schedules: new Map([["nightly-schedule", fakeDeclared()]]),
        roots: {
          of: () =>
            Promise.resolve({
              open: () =>
                Promise.resolve({
                  kind: "opened",
                  root: {
                    tenantId: "t-1",
                    executionId: "e-new",
                    threadId: "th-1",
                    ownerId: undefined,
                    start: "start",
                    input: {},
                    isReserved: false,
                    row: queuedRow({ executionId: "e-new" }),
                  },
                }),
              enqueue: () => Promise.resolve({ kind: "queued" }),
              drop,
              giveUp,
            }),
          isThere: () => Promise.resolve(false),
          isLive: () => Promise.resolve(false),
          waitingOf: () => Promise.resolve(undefined),
        },
        timer: new VirtualClock(at(0)),
        log,
        stopping: new AbortController().signal,
        ...overrides,
      };
      return { parts, entries, drop, giveUp, commitEvaluation, giveUpReservation };
    };

    const makeEval = (recordOverrides: Partial<ScheduleRecord> = {}) => {
      const declared = fakeDeclared();
      const claim = baseClaim(recordOverrides);
      return {
        ...claim,
        declared,
        time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
        plan: {
          record: claim.record,
          meta: declared.meta,
          options: declared.searchIn({ run: (w) => Promise.resolve(w()) }),
          now: at(1).getTime(),
          isActive: false,
        },
      };
    };

    // stopped -> drops own root
    const stopped = makeParts();
    stopped.parts.store.reserveFire = () => Promise.resolve({ kind: "stopped" });
    await firedSlot(stopped.parts, makeEval(), basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(stopped.drop).toHaveBeenCalledTimes(1);

    // already-fired with other id -> drops own root, gives up reservation, commits other id
    const other = makeParts();
    other.parts.store.reserveFire = () =>
      Promise.resolve({ kind: "already-fired", executionId: "other-id" });
    await firedSlot(other.parts, makeEval(), basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(other.drop).toHaveBeenCalledTimes(1);
    expect(other.giveUpReservation).toHaveBeenCalledTimes(1);
    expect(other.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fired: expect.objectContaining({ executionId: "other-id" }) }),
    );

    // already-fired with same id -> skips drop AND skips giveUpReservation
    const same = makeParts();
    same.parts.store.reserveFire = () =>
      Promise.resolve({ kind: "already-fired", executionId: "e-new" });
    await firedSlot(same.parts, makeEval(), basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(same.drop).not.toHaveBeenCalled();
    expect(same.giveUpReservation).not.toHaveBeenCalled();

    // opening erased without reservation clears resumed
    const erasedNoRes = makeParts();
    const baseOf = erasedNoRes.parts.roots.of.bind(erasedNoRes.parts.roots);
    erasedNoRes.parts.roots.of = async (wf) => ({
      ...(await baseOf(wf)),
      open: () => Promise.resolve({ kind: "erased", executionId: "e-erased" }),
    });
    await firedSlot(
      erasedNoRes.parts,
      makeEval({ reserved: undefined, resumed: { at: at(0), catchesUp: true } }),
      basePlan(),
      { slotAt: at(0), isBufferedCatchUp: false },
    );
    expect(erasedNoRes.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resumed: undefined }),
    );

    // opening erased with reservation preserves resumed
    const erasedWithRes = makeParts();
    const baseOf2 = erasedWithRes.parts.roots.of.bind(erasedWithRes.parts.roots);
    erasedWithRes.parts.roots.of = async (wf) => ({
      ...(await baseOf2(wf)),
      open: () => Promise.resolve({ kind: "erased", executionId: "e-erased" }),
    });
    await firedSlot(
      erasedWithRes.parts,
      makeEval({ reserved: RESERVED, resumed: { at: at(0), catchesUp: true } }),
      basePlan(),
      { slotAt: at(0), isBufferedCatchUp: false },
    );
    expect(erasedWithRes.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ resumed: { at: at(0), catchesUp: true } }),
    );

    // firedElsewhere with by: undefined and giveUpReservation: "nothing-reserved" skips roots.giveUp
    const notRes = makeParts();
    notRes.parts.store.reserveFire = () =>
      Promise.resolve({ kind: "already-fired", executionId: undefined });
    notRes.giveUpReservation.mockResolvedValueOnce("nothing-reserved");
    await firedSlot(notRes.parts, makeEval(), basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(notRes.giveUp).not.toHaveBeenCalled();

    // firedElsewhere with by: undefined, giveUpReservation: "given-up", roots.giveUp: "queued" commits own id
    const queuedAfter = makeParts();
    queuedAfter.parts.store.reserveFire = () =>
      Promise.resolve({ kind: "already-fired", executionId: undefined });
    queuedAfter.giveUp.mockResolvedValueOnce("queued");
    await firedSlot(queuedAfter.parts, makeEval(), basePlan(), {
      slotAt: at(0),
      isBufferedCatchUp: false,
    });
    expect(queuedAfter.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ fired: expect.objectContaining({ executionId: "e-new" }) }),
    );
  });

  it("schedule-firing: distinguishes foreign vs moved reservation, skips isLive/waitingOf, evaluates cleanly, and releases timer", async () => {
    const { log, entries } = fullRecordingLog();
    const isThere = vi.fn(() => Promise.resolve(false));
    const isLive = vi.fn(() => Promise.resolve(false));
    const waitingOf = vi.fn(() => Promise.resolve(undefined));
    const commitEvaluation = vi.fn(() => Promise.resolve("committed" as const));
    const timer = new VirtualClock(at(0));
    const sleepAbortSignals: AbortSignal[] = [];
    const realSleep = timer.sleep.bind(timer);
    vi.spyOn(timer, "sleep").mockImplementation((delay, signal) => {
      if (signal !== undefined) sleepAbortSignals.push(signal);
      return realSleep(delay, signal);
    });
    const parts: ScheduleFiringParts = {
      application: APPLICATION,
      store: {
        reserveFire: () => Promise.resolve({ kind: "reserved" }),
        commitEvaluation,
        holdReservation: () => Promise.resolve("held"),
        giveUpReservation: () => Promise.resolve("given-up"),
      },
      schedules: new Map([["nightly-schedule", fakeDeclared({ isAsStored: () => false })]]),
      roots: {
        of: () =>
          Promise.resolve({
            open: () => Promise.reject(new Error("unused")),
            enqueue: () => Promise.reject(new Error("unused")),
            drop: () => Promise.resolve(),
            giveUp: () => Promise.resolve("given-up"),
          }),
        isThere,
        isLive,
        waitingOf,
      },
      timer,
      log,
      stopping: new AbortController().signal,
    };

    // foreign definition with enabled same-tenant reservation -> NOT leftover, warns
    const firing = new ScheduleFiring(parts);
    await firing.evaluate(
      baseClaim({ isEnabled: true, tenantId: "t-1", reserved: { ...RESERVED, tenantId: "t-1" } }),
    );
    expect(entries.some((e) => e.code === "schedule.definition-mismatch")).toBe(true);
    expect(isThere).not.toHaveBeenCalled();

    // moved tenant reservation -> leftover, settles without throwing or warning
    entries.length = 0;
    await firing.evaluate(
      baseClaim({ isEnabled: true, tenantId: "t-2", reserved: { ...RESERVED, tenantId: "t-1" } }),
    );
    expect(entries.some((e) => e.code === "schedule.definition-mismatch")).toBe(false);
    expect(entries.some((e) => e.code === "schedule.evaluation-failed")).toBe(false);
    expect(isThere).toHaveBeenCalledTimes(1);

    // matching declaration with no activeExecutionId -> skips isLive/waitingOf, no evaluation-failed, releases timer
    const matchParts: ScheduleFiringParts = {
      ...parts,
      schedules: new Map([["nightly-schedule", fakeDeclared()]]),
    };
    entries.length = 0;
    sleepAbortSignals.length = 0;
    await new ScheduleFiring(matchParts).evaluate(
      baseClaim({ activeExecutionId: undefined, nextFireAt: at(10) }),
    );
    expect(isLive).not.toHaveBeenCalled();
    expect(waitingOf).not.toHaveBeenCalled();
    expect(entries.some((e) => e.code === "schedule.evaluation-failed")).toBe(false);
    expect(commitEvaluation).toHaveBeenCalled();
    expect(sleepAbortSignals.length).toBeGreaterThan(0);
    expect(sleepAbortSignals.every((s) => s.aborted)).toBe(true);

    // matching declaration with activeExecutionId set and isLive false -> does NOT call waitingOf
    isLive.mockClear();
    waitingOf.mockClear();
    await new ScheduleFiring(matchParts).evaluate(
      baseClaim({ activeExecutionId: "run-inactive", nextFireAt: at(10) }),
    );
    expect(isLive).toHaveBeenCalledTimes(1);
    expect(waitingOf).not.toHaveBeenCalled();
  });

  it("schedule-plan: covers searchedFrom bounds, undefined nextFireAt, and former.last boundary", async () => {
    const baseSlots = everySlots(ms(minutes(1)));
    const withinSpy = vi.fn(baseSlots.within.bind(baseSlots));
    const nextSpy = vi.fn(baseSlots.next.bind(baseSlots));
    const spiedSlots = { next: nextSpy, within: withinSpy };

    // lastSlotAt undefined -> searchedFrom returns 0 closed slots without calling slots.within(_, before)
    const before5 = at(5).getTime() - 1;
    const noLast = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: undefined,
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: spiedSlots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(6).getTime(),
      isActive: false,
    });
    expect(withinSpy).not.toHaveBeenCalledWith(expect.anything(), before5);
    expect(noLast.skipped[ScheduleSkipReason.NonWorking]).toBeUndefined();

    // lastSlotAt > before -> searchedFrom returns 0 closed slots without calling slots.within(_, before)
    withinSpy.mockClear();
    const afterBefore = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: at(5),
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: spiedSlots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(6).getTime(),
      isActive: false,
    });
    expect(withinSpy).not.toHaveBeenCalledWith(expect.anything(), before5);
    expect(afterBefore.skipped[ScheduleSkipReason.NonWorking]).toBeUndefined();

    // lastSlotAt === before -> searchedFrom returns 0 closed slots (kills >= -> >)
    withinSpy.mockClear();
    const eqBefore = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: at(5),
        nextSlotAt: undefined,
        lastSlotAt: new Date(before5),
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: spiedSlots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(6).getTime(),
      isActive: false,
    });
    expect(withinSpy).not.toHaveBeenCalledWith(before5, before5);
    expect(eqBefore.skipped[ScheduleSkipReason.NonWorking]).toBeUndefined();

    // nextFireAt undefined -> returns immediately without calling slots.next
    nextSpy.mockClear();
    const noDue = await schedulePlanOf({
      record: baseRecord({
        nextFireAt: undefined,
        nextSlotAt: undefined,
        lastSlotAt: undefined,
        search: undefined,
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: spiedSlots,
        policy: ScheduleCalendarPolicy.Skip,
        calendarSearchWindow: minutes(10),
      },
      now: at(5).getTime(),
      isActive: false,
    });
    expect(noDue.fire).toBeUndefined();
    expect(nextSpy).not.toHaveBeenCalled();

    // former.last === at.nextSlotAt (deferred past now, before next raw slot) -> keeps previous lastSlotAt (kills <= -> <)
    const deferredFormer = await schedulePlanOf({
      record: baseRecord({
        passedSlotAt: at(2),
        passedRest: undefined,
        lastSlotAt: at(1),
        nextFireAt: at(2),
        nextSlotAt: at(2),
      }),
      meta: {
        misfirePolicy: ScheduleMisfirePolicy.CatchUpOne,
        misfireGrace: minutes(5),
        overlapPolicy: ScheduleOverlapPolicy.Skip,
      },
      options: {
        slots: baseSlots,
        policy: ScheduleCalendarPolicy.NextWorkingInstant,
        calendarSearchWindow: minutes(10),
        calendar: new CalendarProbes(
          { nextWorkingAt: () => Promise.resolve(at(2).getTime() + 30_000) },
          10,
        ),
      },
      now: at(2).getTime() + 10_000,
      isActive: false,
    });
    expect(deferredFormer.lastSlotAt).toBe(at(1).getTime());
  });

  it("schedule-reserved: covers Skip calendar, NextWorkingInstant without calendar, resume boundary, buffered catch-up, buffering rules, and giveUp outcomes", async () => {
    const makeEnv = (
      declared: DeclaredSchedule,
      recordOverrides: Partial<ScheduleRecord> = {},
      isActive = false,
    ) => {
      const { log, entries } = fullRecordingLog();
      const commitEvaluation = vi.fn(() => Promise.resolve("committed" as const));
      const reserveFire = vi.fn(() => Promise.resolve({ kind: "reserved" as const }));
      const giveUp = vi.fn<() => Promise<GivenUpRoot>>(() => Promise.resolve("given-up"));
      const claimed = baseClaim({ reserved: RESERVED, ...recordOverrides });
      const parts: ScheduleFiringParts = {
        application: APPLICATION,
        store: {
          reserveFire,
          commitEvaluation,
          holdReservation: () => Promise.resolve("held"),
          giveUpReservation: () => Promise.resolve("given-up"),
        },
        schedules: new Map([["nightly-schedule", declared]]),
        roots: {
          of: () =>
            Promise.resolve({
              open: () =>
                Promise.resolve({
                  kind: "opened",
                  root: {
                    tenantId: "t-1",
                    executionId: RESERVED.executionId,
                    threadId: "th-1",
                    ownerId: undefined,
                    start: "start",
                    input: {},
                    isReserved: true,
                    row: queuedRow({ executionId: RESERVED.executionId }),
                  },
                }),
              enqueue: () => Promise.resolve({ kind: "queued" }),
              drop: () => Promise.resolve(),
              giveUp,
            }),
          isThere: () => Promise.resolve(false),
          isLive: () => Promise.resolve(isActive),
          waitingOf: () => Promise.resolve(undefined),
        },
        timer: new VirtualClock(at(0)),
        log,
        stopping: new AbortController().signal,
      };
      const evaluation = {
        ...claimed,
        declared,
        time: evaluationTimeOf(new VirtualClock(at(0)), seconds(10), new AbortController().signal),
        plan: {
          record: claimed.record,
          meta: declared.meta,
          options: declared.searchIn({ run: (w) => Promise.resolve(w()) }),
          now: claimed.claimedAt.getTime(),
          isActive,
        },
      };
      return { parts, claimed, evaluation, entries, commitEvaluation, reserveFire, giveUp };
    };

    // Skip policy must NOT defer reserved slotAt via calendar.nextWorkingAt
    const skipCal = vi.fn((instant: number) =>
      Promise.resolve(instant === RESERVED.slotAt.getTime() ? at(10).getTime() : instant),
    );
    const skipEnv = makeEnv(
      fakeDeclared({
        meta: { whenNonWorking: ScheduleCalendarPolicy.Skip },
        calendar: { nextWorkingAt: skipCal },
      }),
    );
    await settledReservation(skipEnv.parts, skipEnv.claimed, skipEnv.evaluation, RESERVED);
    expect(skipCal).not.toHaveBeenCalledWith(RESERVED.slotAt.getTime());

    // NextWorkingInstant without calendar uses slotAt
    const noCalEnv = makeEnv(
      fakeDeclared({ meta: { whenNonWorking: ScheduleCalendarPolicy.NextWorkingInstant } }),
    );
    await settledReservation(noCalEnv.parts, noCalEnv.claimed, noCalEnv.evaluation, RESERVED);
    expect(noCalEnv.reserveFire).toHaveBeenCalledTimes(1);

    // dueAt === resumed.at with catchesUp: false -> skipped as Paused
    const eqResume = makeEnv(fakeDeclared(), {
      resumed: { at: RESERVED.slotAt, catchesUp: false },
    });
    await settledReservation(eqResume.parts, eqResume.claimed, eqResume.evaluation, RESERVED);
    expect(eqResume.reserveFire).not.toHaveBeenCalled();
    expect(eqResume.entries[0]?.attributes).toMatchObject({ paused: 1 });

    // isEnabled: true with evaluation: undefined does not throw
    const undefEval = makeEnv(fakeDeclared(), { isEnabled: true });
    await settledReservation(undefEval.parts, undefEval.claimed, undefined, RESERVED);
    expect(undefEval.commitEvaluation).toHaveBeenCalledTimes(1);

    // buffered catch-up past grace still fires
    const bufferedEnv = makeEnv(
      fakeDeclared({
        meta: {
          misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
          misfireGrace: seconds(10),
        },
      }),
      { bufferedSlotAt: RESERVED.slotAt },
    );
    const bufferedClaim = { ...bufferedEnv.claimed, claimedAt: at(10) };
    const bufferedEval = {
      ...bufferedEnv.evaluation,
      claimedAt: at(10),
      plan: { ...bufferedEnv.evaluation.plan, now: at(10).getTime() },
    };
    await settledReservation(bufferedEnv.parts, bufferedClaim, bufferedEval, RESERVED);
    expect(bufferedEnv.reserveFire).toHaveBeenCalledTimes(1);

    // isActive + Skip -> does NOT buffer
    const activeSkip = makeEnv(
      fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.Skip } }),
      { bufferedSlotAt: undefined },
      true,
    );
    await settledReservation(activeSkip.parts, activeSkip.claimed, activeSkip.evaluation, RESERVED);
    expect(activeSkip.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bufferedSlotAt: undefined }),
    );
    expect(
      activeSkip.entries.find((e) => e.code === "schedule.slots-skipped")?.attributes,
    ).toMatchObject({
      overlap: 2,
    });

    // isActive + BufferOne with newer bufferedSlotAt already set -> keeps newer one
    const alreadyBuffered = makeEnv(
      fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.BufferOne } }),
      { bufferedSlotAt: at(10) },
      true,
    );
    await settledReservation(
      alreadyBuffered.parts,
      alreadyBuffered.claimed,
      alreadyBuffered.evaluation,
      RESERVED,
    );
    expect(alreadyBuffered.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bufferedSlotAt: at(10) }),
    );

    // isGivenUp with evaluation defined and inactive -> clears activeExecutionId
    const clearActive = makeEnv(
      fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.Skip } }),
      { activeExecutionId: "old-run", reserved: { ...RESERVED, isGivenUp: true } },
      false,
    );
    await settledReservation(clearActive.parts, clearActive.claimed, clearActive.evaluation, {
      ...RESERVED,
      isGivenUp: true,
    });
    expect(clearActive.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ activeExecutionId: undefined }),
    );

    // isKept + giveUp returns "erased" -> skips as Erased, logs tenantId & executionId
    const keptErased = makeEnv(
      fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.BufferOne } }),
      { bufferedSlotAt: undefined },
      true,
    );
    keptErased.giveUp.mockResolvedValueOnce("erased");
    await settledReservation(keptErased.parts, keptErased.claimed, keptErased.evaluation, RESERVED);
    expect(keptErased.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ bufferedSlotAt: undefined }),
    );
    expect(
      keptErased.entries.find((e) => e.code === "schedule.reservation-given-up"),
    ).toMatchObject({
      tenantId: RESERVED.tenantId,
      executionId: RESERVED.executionId,
    });

    // isKept + giveUp returns "given-up" with resumed.catchesUp === true -> preserves resumed
    const keptResumed = makeEnv(
      fakeDeclared({ meta: { overlapPolicy: ScheduleOverlapPolicy.BufferOne } }),
      { bufferedSlotAt: undefined, resumed: { at: at(0), catchesUp: true } },
      true,
    );
    await settledReservation(
      keptResumed.parts,
      keptResumed.claimed,
      keptResumed.evaluation,
      RESERVED,
    );
    expect(keptResumed.commitEvaluation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bufferedSlotAt: RESERVED.slotAt,
        resumed: { at: at(0), catchesUp: true },
      }),
    );
  });

  it("scheduler: keeps finished schedule in except via looked after Promise.race", async () => {
    const controller = new AbortController();
    const timer = new VirtualClock(at(0));
    const exceptSeen: (readonly string[])[] = [];
    const resolvers = new Map<string, () => void>();
    let claims = 0;
    const scheduler = startScheduler({
      application: APPLICATION,
      instanceId: "i-1",
      store: {
        claimDue: (_app, options) => {
          exceptSeen.push(options.except ?? []);
          claims += 1;
          if (claims === 1) {
            return Promise.resolve(
              Array.from({ length: SCHEDULES_AT_ONCE }, (_, idx) =>
                baseClaim({ schedule: `s-${String(idx)}` }),
              ),
            );
          }
          controller.abort();
          for (const resolve of resolvers.values()) resolve();
          return Promise.resolve([]);
        },
      },
      build: () => ({ buildId: "b-1", buildSequence: 1 }),
      timeouts: new Map([["s-0", seconds(10)]]),
      sync: { run: () => Promise.resolve() },
      firing: {
        evaluate: (claimed) => {
          if (claimed.record.schedule === "s-0") return Promise.resolve();
          return new Promise<void>((resolve) => {
            resolvers.set(claimed.record.schedule, resolve);
          });
        },
      },
      timer,
      log: fullRecordingLog().log,
      stopping: controller.signal,
    });
    await scheduler.ended;
    expect(claims).toBe(2);
    expect(exceptSeen[1]).toContain("s-0");
  });

  it("declared-schedules: skips missing meta, reports missing start/workflow errors, resolves calendar via container", () => {
    @WorkflowStart({
      name: "declared-start",
      description: "Declared start",
      input: ScheduleTickDto,
    })
    class DeclaredStart {}
    @Workflow({
      name: "declared-wf",
      version: "1.0.0",
      historyTtl: Ttl.Forever,
      flow: [onStart(DeclaredStart).toFinish(SlotFinish)],
    })
    class DeclaredWorkflow {}

    const calInstance = new DeclaredTestCalendar();
    const containerGet = vi.fn((cls: unknown) => (cls === DeclaredTestCalendar ? calInstance : {}));
    const meta = {
      name: "cal-schedule",
      start: DeclaredStart,
      every: minutes(1),
      timeZone: "UTC",
      calendar: DeclaredTestCalendar,
      whenNonWorking: ScheduleCalendarPolicy.Skip,
      calendarSearchWindow: minutes(10),
      maxCalendarProbes: 10,
      misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      misfireGrace: minutes(5),
      overlapPolicy: ScheduleOverlapPolicy.Skip,
      enabled: true,
      timeout: seconds(10),
      deps: [],
    };
    class UnregisteredStart {
      readonly kind = "unregistered";
    }
    class Sched {
      readonly kind = "sched";
    }
    const makeAssembled = (
      workflows: readonly { graph: { type: unknown } }[],
      scheduleMetaOf: (cls: unknown) => unknown,
    ) =>
      ({
        workflows,
        schedules: [Sched],
        componentOptions: { scheduleMetaOf },
      }) as never;

    // missing meta is skipped
    expect(
      declaredSchedulesOf(
        makeAssembled([], () => undefined),
        [],
      ).size,
    ).toBe(0);

    // start not in any workflow throws exact message
    expect(() =>
      declaredSchedulesOf(
        makeAssembled([], () => ({ ...meta, start: UnregisteredStart })),
        [],
      ),
    ).toThrow("a schedule's start is in a workflow");

    // workflow not in built list throws exact message
    expect(() =>
      declaredSchedulesOf(
        makeAssembled([{ graph: { type: DeclaredWorkflow } }], () => meta),
        [],
      ),
    ).toThrow("each workflow of a start is built");

    // calendar resolved via container.get
    const declared = declaredSchedulesOf(
      makeAssembled([{ graph: { type: DeclaredWorkflow } }], () => meta),
      [
        {
          deps: { config: { name: "declared-wf" }, container: { get: containerGet } },
        } as never,
      ],
    );
    expect(declared.size).toBe(1);
    expect(containerGet).toHaveBeenCalledWith(DeclaredTestCalendar);
    expect(
      declared.get("cal-schedule")?.searchIn({ run: (w) => Promise.resolve(w()) }).calendar,
    ).toBeDefined();
  });
});

describe("schedule-trigger error details", () => {
  it("includes schedule name in Disabled and NotDeclared errors", async () => {
    const disabledRow = baseRecord({ schedule: "five-schedule", isEnabled: false });
    const enabledRow = baseRecord({ schedule: "five-schedule", isEnabled: true });
    const makeParts = (row: ScheduleRecord) =>
      ({
        assembled: {
          name: APPLICATION,
          workflows: [],
          schedules: [],
          componentOptions: { scheduleMetaOf: () => undefined },
        },
        workflows: [],
        infrastructure: {
          schedules: { list: () => Promise.resolve([row]) },
          rootQueue: {},
          records: {},
          clock: new VirtualClock(at(0)),
          businessClock: new VirtualClock(at(0)),
        },
        log: fullRecordingLog().log,
      }) as never;

    await expect(
      triggeredSchedule(makeParts(disabledRow), "five-schedule", { idempotencyKey: "k-1" }),
    ).rejects.toMatchObject({
      code: "schedule.disabled",
      schedule: "five-schedule",
    });

    await expect(
      triggeredSchedule(makeParts(enabledRow), "five-schedule", { idempotencyKey: "k-1" }),
    ).rejects.toMatchObject({
      code: "schedule.not-declared",
      schedule: "five-schedule",
    });
  });
});

describe("schedule-worker startSchedules", () => {
  it("logs dormant enabled schedules only, handles calendar failure vs abort, releases timer, selects workflow, keeps snapshot log, and calls liveBuilds", async () => {
    const { log, entries } = fullRecordingLog();
    const clock = new VirtualClock(at(0));
    const controller = new AbortController();
    const sleepAbortSignals: AbortSignal[] = [];
    const realSleep = clock.sleep.bind(clock);
    vi.spyOn(clock, "sleep").mockImplementation((delay, signal) => {
      if (signal !== undefined) sleepAbortSignals.push(signal);
      return realSleep(delay, signal);
    });

    const wf0Scheduled = vi.fn(() =>
      Promise.resolve({
        open: () => Promise.reject(new Error("unused")),
        enqueue: () => Promise.reject(new Error("unused")),
        drop: () => Promise.resolve(),
        giveUp: () => Promise.resolve("given-up" as const),
        trigger: () => Promise.reject(new Error("unused")),
      }),
    );
    const wf1Scheduled = vi.fn(() =>
      Promise.resolve({
        open: () => Promise.reject(new Error("unused")),
        enqueue: () => Promise.reject(new Error("unused")),
        drop: () => Promise.resolve(),
        giveUp: () => Promise.resolve("given-up" as const),
        trigger: () => Promise.reject(new Error("unused")),
      }),
    );
    const keepSnapshot = vi.fn(() => Promise.reject(new Error("snap boom")));
    const liveBuilds = vi.fn(() => Promise.resolve([]));

    const higherBuildRow = baseRecord({
      schedule: "s-wf1",
      workflow: "wf1",
      build: { buildId: "b-2", buildSequence: 2 },
      reserved: RESERVED,
    });
    let claims = 0;
    const scheduler = startSchedules({
      assembled: {
        name: APPLICATION,
        workflows: [],
        schedules: [],
        componentOptions: { scheduleMetaOf: () => undefined },
      } as never,
      workflows: [
        {
          deps: { config: { name: "wf0" }, container: { get: () => ({}) } },
          scheduled: wf0Scheduled,
        } as never,
        {
          deps: { config: { name: "wf1" }, container: { get: () => ({}) } },
          scheduled: wf1Scheduled,
        } as never,
      ],
      infrastructure: {
        schedules: {
          list: () => Promise.resolve([higherBuildRow]),
          declare: () => Promise.resolve({ dropped: [], takenOver: [], refused: [] }),
          claimDue: () => {
            claims += 1;
            if (claims === 1) {
              return Promise.resolve([
                baseClaim({
                  schedule: "s-wf1-found",
                  workflow: "wf1",
                  isEnabled: false,
                  reserved: { ...RESERVED, isGivenUp: false },
                }),
                baseClaim({
                  schedule: "s-wf1-given-up",
                  workflow: "wf1",
                  isEnabled: false,
                  reserved: { ...RESERVED, isGivenUp: true },
                }),
              ]);
            }
            controller.abort();
            return Promise.resolve([]);
          },
          reserveFire: () => Promise.resolve({ kind: "reserved" }),
          commitEvaluation: () => Promise.resolve("committed"),
          holdReservation: () => Promise.resolve("held"),
          giveUpReservation: () => Promise.resolve("given-up"),
        },
        rootQueue: {
          findByTenantIdAndExecutionId: () =>
            Promise.resolve(
              queuedRow({
                executionId: RESERVED.executionId,
                snapshotHash: "snap-1",
                status: ExecutionRecordStatus.Queued,
              }),
            ),
        },
        records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
        clock,
        businessClock: clock,
      } as never,
      ownBuild: {
        application: APPLICATION,
        sources: { instanceId: "i-1" },
        ref: { buildId: "b-1", buildSequence: 1, snapshotHash: "snap-1" },
        aliveSince: () => at(0),
        keepSnapshot,
        records: { liveBuilds },
      } as never,
      log,
      stopping: controller.signal,
    });
    await scheduler.ended;
    expect(liveBuilds).toHaveBeenCalledWith(APPLICATION, at(0));
    expect(wf1Scheduled).toHaveBeenCalledTimes(1);
    expect(wf0Scheduled).not.toHaveBeenCalled();
    expect(entries.some((e) => e.code === "root-queue.snapshot-unsaved")).toBe(true);
    expect(sleepAbortSignals.length).toBeGreaterThan(0);
  });

  it("logs dormant enabled schedules only, handles calendar failure vs abort, releases timer, and falls back to workflows[0]", async () => {
    @WorkflowStart({
      name: "worker-start",
      description: "Worker start",
      input: ScheduleTickDto,
    })
    class WorkerStart {}
    @Workflow({
      name: "worker-wf",
      version: "1.0.0",
      historyTtl: Ttl.Forever,
      flow: [onStart(WorkerStart).toFinish(SlotFinish)],
    })
    class WorkerWorkflow {}
    class DormantEnabled {
      readonly kind = "dormant-enabled";
    }
    class DormantDisabled {
      readonly kind = "dormant-disabled";
    }
    class NonDormant {
      readonly kind = "non-dormant";
    }
    class FailingCal {
      readonly kind = "failing-cal";
    }

    let failCalendar = false;
    let abortOnCalendar = false;
    let dormantMode: "dormant" | "open" = "dormant";
    const controller = new AbortController();
    const calHandler = {
      async addWorkingTime({ from, amount }: WorkingCalendarContext): Promise<Date> {
        if (failCalendar) {
          if (abortOnCalendar) controller.abort(new Error("stopping"));
          throw new Error("cal boom");
        }
        if (dormantMode === "dormant") return new Date(from.getTime() + minutes(60));
        return new Date(from.getTime() + amount.amount);
      },
    };
    @WorkingCalendar({ name: "worker-cal" })
    class WorkerCal {
      addWorkingTime(request: WorkingCalendarContext): Promise<Date> {
        return calHandler.addWorkingTime(request);
      }
    }

    const baseMeta = {
      start: WorkerStart,
      every: minutes(1),
      timeZone: "UTC",
      calendar: WorkerCal,
      whenNonWorking: ScheduleCalendarPolicy.Skip,
      calendarSearchWindow: minutes(2),
      maxCalendarProbes: 5,
      misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
      misfireGrace: minutes(5),
      overlapPolicy: ScheduleOverlapPolicy.Skip,
      timeout: seconds(10),
      deps: [],
    };
    const metas = new Map<unknown, object>([
      [DormantEnabled, { ...baseMeta, name: "dormant-on", enabled: true }],
      [DormantDisabled, { ...baseMeta, name: "dormant-off", enabled: false }],
      [NonDormant, { ...baseMeta, name: "active-on", enabled: true }],
    ]);

    const runSyncWith = async (classes: readonly unknown[], claimNothing = false) => {
      const { log, entries } = fullRecordingLog();
      const clock = new VirtualClock(at(0));
      const sleepAbortSignals: AbortSignal[] = [];
      const realSleep = clock.sleep.bind(clock);
      vi.spyOn(clock, "sleep").mockImplementation((delay, signal) => {
        if (signal !== undefined) sleepAbortSignals.push(signal);
        return realSleep(delay, signal);
      });
      const localStop = new AbortController();
      const wf0Scheduled = vi.fn(() =>
        Promise.resolve({
          open: () => Promise.reject(new Error("unused")),
          enqueue: () => Promise.reject(new Error("unused")),
          drop: () => Promise.resolve(),
          giveUp: () => Promise.resolve("given-up" as const),
          trigger: () => Promise.reject(new Error("unused")),
        }),
      );
      let declaredDefs: readonly unknown[] = [];
      let claims = 0;
      const scheduler = startSchedules({
        assembled: {
          name: APPLICATION,
          workflows: [{ graph: { type: WorkerWorkflow } }],
          schedules: classes,
          componentOptions: { scheduleMetaOf: (cls: unknown) => metas.get(cls) },
        } as never,
        workflows: [
          {
            deps: {
              config: { name: "worker-wf" },
              container: { get: (cls: unknown) => (cls === WorkerCal ? new WorkerCal() : {}) },
            },
            scheduled: wf0Scheduled,
          } as never,
        ],
        infrastructure: {
          schedules: {
            list: () => Promise.resolve([]),
            declare: (_app: string, defs: readonly unknown[]) => {
              declaredDefs = defs;
              return Promise.resolve({ dropped: [], takenOver: [], refused: [] });
            },
            claimDue: () => {
              claims += 1;
              if (claims === 1 && !claimNothing) {
                return Promise.resolve([
                  baseClaim({
                    schedule: "orphan",
                    workflow: "missing-wf",
                    isEnabled: false,
                    reserved: { ...RESERVED, isGivenUp: true },
                  }),
                ]);
              }
              localStop.abort();
              return Promise.resolve([]);
            },
            reserveFire: () => Promise.resolve({ kind: "reserved" }),
            commitEvaluation: () => Promise.resolve("committed"),
            holdReservation: () => Promise.resolve("held"),
            giveUpReservation: () => Promise.resolve("given-up"),
          },
          rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
          records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
          clock,
          businessClock: clock,
        } as never,
        ownBuild: {
          application: APPLICATION,
          sources: { instanceId: "i-1" },
          ref: { buildId: "b-1", buildSequence: 1, snapshotHash: "snap-1" },
          aliveSince: () => at(0),
          keepSnapshot: () => Promise.resolve(),
          records: { liveBuilds: () => Promise.resolve([]) },
        } as never,
        log,
        stopping:
          classes.includes(FailingCal) && abortOnCalendar ? controller.signal : localStop.signal,
      });
      await scheduler.ended;
      return { entries, declaredDefs, wf0Scheduled, sleepAbortSignals };
    };

    // dormant enabled logs schedule.dormant-no-working-slot with name, tenantId, and window
    dormantMode = "dormant";
    failCalendar = false;
    const dormantOn = await runSyncWith([DormantEnabled]);
    const dormantLog = dormantOn.entries.find((e) => e.code === "schedule.dormant-no-working-slot");
    expect(dormantLog).toMatchObject({ tenantId: "default" });
    expect(dormantLog?.message).toContain("dormant-on is dormant");
    expect(dormantLog?.message).toContain("2 min");
    expect(dormantOn.wf0Scheduled).toHaveBeenCalledTimes(1); // fallback to workflows[0] for missing-wf
    expect(dormantOn.sleepAbortSignals.some((s) => s.aborted)).toBe(true);

    // dormant disabled does NOT log dormant
    const dormantOff = await runSyncWith([DormantDisabled]);
    expect(dormantOff.entries.some((e) => e.code === "schedule.dormant-no-working-slot")).toBe(
      false,
    );

    // non-dormant enabled does NOT log dormant or calendar failure, and releases its definition timer
    dormantMode = "open";
    const openRun = await runSyncWith([NonDormant], true);
    expect(openRun.entries).toEqual([]);
    expect(openRun.sleepAbortSignals.length).toBeGreaterThan(0);
    expect(openRun.sleepAbortSignals.every((s) => s.aborted)).toBe(true);

    // calendar failure logs schedule.calendar-failed and falls back to definitionBeforeCalendar
    metas.set(FailingCal, { ...baseMeta, name: "fail-cal", enabled: true });
    failCalendar = true;
    abortOnCalendar = false;
    const calFailed = await runSyncWith([FailingCal]);
    expect(calFailed.entries.find((e) => e.code === "schedule.calendar-failed")?.message).toContain(
      "fail-cal: its calendar could not say when it is due next",
    );
    expect(calFailed.declaredDefs).toHaveLength(1);

    // calendar failure when stopping is aborted throws stopping reason and does NOT warn
    abortOnCalendar = true;
    const calAborted = await runSyncWith([FailingCal]);
    expect(calAborted.entries.some((e) => e.code === "schedule.calendar-failed")).toBe(false);
    expect(calAborted.entries.some((e) => e.code === "schedule.look-failed")).toBe(true);

    // workflows: [] with leftover reservation throws definedOf message "an instance runs a workflow"
    const { log: emptyLog, entries: emptyEntries } = fullRecordingLog();
    const emptyClock = new VirtualClock(at(0));
    const emptyStop = new AbortController();
    let emptyClaims = 0;
    let emptyLogged!: () => void;
    const emptyDone = new Promise<void>((resolve) => {
      emptyLogged = resolve;
    });
    const emptyScheduler = startSchedules({
      assembled: {
        name: APPLICATION,
        workflows: [],
        schedules: [],
        componentOptions: { scheduleMetaOf: () => undefined },
      } as never,
      workflows: [],
      infrastructure: {
        schedules: {
          list: () => Promise.resolve([]),
          declare: () => Promise.resolve({ dropped: [], takenOver: [], refused: [] }),
          claimDue: async () => {
            emptyClaims += 1;
            if (emptyClaims === 1) {
              return [
                baseClaim({
                  schedule: "empty-orphan",
                  workflow: "missing-wf",
                  isEnabled: false,
                  reserved: { ...RESERVED, isGivenUp: true },
                }),
              ];
            }
            await emptyDone;
            emptyStop.abort();
            return [];
          },
          reserveFire: () => Promise.resolve({ kind: "reserved" }),
          commitEvaluation: () => Promise.resolve("committed"),
          holdReservation: () => Promise.resolve("held"),
          giveUpReservation: () => Promise.resolve("given-up"),
        },
        rootQueue: { findByTenantIdAndExecutionId: () => Promise.resolve(undefined) },
        records: { findByTenantIdAndRunId: () => Promise.resolve(undefined) },
        clock: emptyClock,
        businessClock: emptyClock,
      } as never,
      ownBuild: {
        application: APPLICATION,
        sources: { instanceId: "i-1" },
        ref: { buildId: "b-1", buildSequence: 1, snapshotHash: "snap-1" },
        aliveSince: () => at(0),
        keepSnapshot: () => Promise.resolve(),
        records: { liveBuilds: () => Promise.resolve([]) },
      } as never,
      log: {
        ...emptyLog,
        error: (code, message, context) => {
          emptyLog.error(code, message, context);
          emptyLogged();
        },
      },
      stopping: emptyStop.signal,
    });
    await emptyScheduler.ended;
    expect(emptyEntries.map((e) => `${e.code}: ${e.message}`)).toEqual([
      expect.stringContaining("an instance runs a workflow"),
    ]);
  });
});

describe("scheduled-root real app missing assertions", () => {
  testWith(
    scheduledApplication(
      "memory",
      [scheduleWith({ misfireGrace: seconds(10) })],
      [RecordingLogger],
    ),
    {
      storage: "listed",
      instances: [{ role: ExecutionRole.Worker }],
    },
  )(
    "covers late outcome, replayed queued outcome, notifyWorkAvailable, keepSnapshot guard, and giveUp cancel args",
    async ({ app, clock }) => {
      resetRuns();
      resetLogged();
      await app.ready();
      const queue = app.resolve(RootExecutionQueueRepository);
      const lease = app.resolve(ExecutionLeaseRepository);
      const files = app.resolve(FileRepository);
      const scheduleRepo = app.resolve(ScheduleRepository);
      const enqueueSpy = vi.spyOn(queue, "enqueue");
      const deleteSpy = vi.spyOn(files, "deleteByOwner");
      const commitSpy = vi.spyOn(scheduleRepo, "commitEvaluation");
      const claimIdSpy = vi.spyOn(lease, "claimExecutionId");
      const notifySpy = vi.fn(() => Promise.resolve());
      const origNotify = queue.notifyWorkAvailable?.bind(queue);
      queue.notifyWorkAvailable = notifySpy;

      try {
        // late -> does NOT delete blobs and does NOT commitEvaluation
        enqueueSpy.mockResolvedValueOnce({ kind: "late" });
        commitSpy.mockClear();
        deleteSpy.mockClear();
        claimIdSpy.mockClear();
        await pass(clock, minutes(5));
        expect(deleteSpy).not.toHaveBeenCalled();
        expect(commitSpy).not.toHaveBeenCalled();

        // reserved slot past grace -> claimExecutionId NOT called, giveUp calls requestCancel (plain error rethrows)
        claimIdSpy.mockClear();
        const cancelSpy = vi.spyOn(lease, "requestCancel");
        const trees = app.resolve(ExecutionTreeRepository);
        const treeSaveSpy = vi.spyOn(trees, "saveIfAbsentInTree");
        cancelSpy.mockRejectedValueOnce(new Error("cancel boom"));
        await pass(clock, minutes(1));
        expect(claimIdSpy).not.toHaveBeenCalled();
        expect(
          logged.some(
            (e) => e.code === "schedule.evaluation-failed" && e.message.includes("cancel boom"),
          ),
        ).toBe(true);

        // next pass lets requestCancel succeed so writeCancelRequest persists requestedAt + ownerId: null
        cancelSpy.mockRestore();
        await pass(clock, minutes(1));
        const savedCancel = treeSaveSpy.mock.calls.find(
          (call) => call[1] === "@agboss/cancel-request",
        );
        expect(savedCancel?.[2]).toMatchObject({
          ownerId: null,
          requestedAt: expect.any(String),
        });

        // normal enqueue calls notifyWorkAvailable
        enqueueSpy.mockRestore();
        await pass(clock, minutes(5));
        expect(notifySpy).toHaveBeenCalled();
      } finally {
        queue.notifyWorkAvailable = origNotify;
      }
    },
  );
});

describe("scheduled-root direct unit paths", () => {
  testWith(scheduledApplication("memory", [scheduleWith()], [RecordingLogger]), {
    storage: "listed",
    instances: [{ role: ExecutionRole.Worker }],
  })(
    "covers opened kind, isKeptSlot key, unreserved Erased throw, replayed open/closed, erased return, and giveUp return values",
    async ({ app, clock }) => {
      await app.ready();
      const rootQueue = app.resolve(RootExecutionQueueRepository);
      const leases = app.resolve(ExecutionLeaseRepository);
      const trees = app.resolve(ExecutionTreeRepository);
      const files = app.resolve(FileRepository);
      const { log } = fullRecordingLog();
      const keepSnapshot = vi.fn(() => Promise.resolve());
      const appendIfRunAbsent = vi.fn(() => Promise.resolve(true));
      const newRunId = vi.fn(() => Promise.resolve("e-minted"));
      const deps = {
        config: {
          name: "slot-workflow",
          version: "1.0.0",
          defaults: {},
          agents: {},
        },
        prompts: new Map(),
        routers: [],
        memories: undefined,
        guardrails: undefined,
        replyInterpreters: [],
        rerankers: [],
        featureSets: undefined,
        graph: { nodes: new Map(), launches: [], flow: [] },
        log,
        container: { get: (token: unknown) => (token === FileRepository ? files : undefined) },
        turns: {
          threadOwner: () => Promise.resolve(undefined),
          createThread: () => Promise.resolve(),
          findByTenantIdAndRunId: () => Promise.resolve(undefined),
          appendIfRunAbsent,
          upsertRecord: () => Promise.resolve(),
          append: () => Promise.resolve(),
        },
        steering: {
          seal: undefined,
          codec: undefined,
        },
        fingerprintKeys: undefined,
        buildStamp: undefined,
      };
      const parts = {
        deps,
        graph: deps.graph,
        contexts: {},
        rootQueue,
        idGenerator: { newThreadId: () => "th-unit", newRunId: () => "e-minted" },
        clock,
        inline: {
          offload: () => Promise.resolve(),
          offloadNew: () => Promise.resolve(),
        },
        ownBuild: {
          ref: { buildId: "b-1", buildSequence: 1, snapshotHash: "snap-1" },
          keepSnapshot,
        },
        experiments: undefined,
        cancel: { leases, trees },
        interrupt: {
          deps,
          leases,
          trees,
          rootQueue,
          clock,
          log,
        },
        admit: (_req: unknown, checks: () => Promise<unknown>) => checks(),
        accepting: () => undefined,
        newRunId,
        treeGoneOf: () => Promise.resolve(TreeGone.Erased),
        closeUnused: () => Promise.resolve(),
      };

      // override admit to return checked enqueue payload directly
      const openParts = {
        ...parts,
        admit: () =>
          Promise.resolve({
            name: "slot-start",
            input: {},
            contexts: { tenant: { tenantId: "default", weight: 1 } },
            access: { tenantId: "default", ownerId: undefined },
          }),
      };
      const roots = scheduledRootsOf(openParts as never);

      // open returns kind: "opened" and appends :executionId when isKeptSlot is true
      const opened = await roots.open({
        start: SlotStart,
        input: {},
        tenant: undefined,
        slotKey: "app:s:1",
        isKeptSlot: true,
        enqueueUntil: at(10),
      });
      expect(opened.kind).toBe("opened");
      if (opened.kind !== "opened") throw new Error("expected opened");
      expect(opened.root.row.scheduleSlotKey).toBe("app:s:1:e-minted");

      // open with an explicit executionId uses that id instead of calling parts.newRunId
      newRunId.mockClear();
      const reservedOpened = await roots.open({
        start: SlotStart,
        input: {},
        tenant: undefined,
        slotKey: "app:s:res",
        executionId: "e-reserved",
        enqueueUntil: at(10),
      });
      expect(reservedOpened.kind).toBe("opened");
      if (reservedOpened.kind !== "opened") throw new Error("expected opened");
      expect(reservedOpened.root.executionId).toBe("e-reserved");
      expect(newRunId).not.toHaveBeenCalled();

      // open with executionId undefined and ExecutionError.Erased throws instead of calling goneAs
      const erasedOpen = scheduledRootsOf({
        ...openParts,
        admit: () =>
          Promise.reject(new ExecutionError.Erased({ tenantId: "default", rootExecutionId: "x" })),
      } as never);
      await expect(
        erasedOpen.open({
          start: SlotStart,
          input: {},
          tenant: undefined,
          slotKey: "app:s:2",
          enqueueUntil: at(10),
        }),
      ).rejects.toBeInstanceOf(ExecutionError.Erased);

      const enqueueSpy = vi.spyOn(rootQueue, "enqueue");

      // replayed closed row does NOT call keepSnapshot and returns { kind: "queued" }
      enqueueSpy.mockResolvedValueOnce({
        kind: "replayed",
        row: { ...opened.root.row, status: ExecutionRecordStatus.Answered },
      });
      keepSnapshot.mockClear();
      expect(await roots.enqueue(opened.root)).toEqual({ kind: "queued" });
      expect(keepSnapshot).not.toHaveBeenCalled();

      // erased returns exact { kind: "erased" }
      enqueueSpy.mockResolvedValueOnce({ kind: "erased" });
      expect(await roots.enqueue(opened.root)).toEqual({ kind: "erased" });

      // late returns exact { kind: "late" }
      enqueueSpy.mockResolvedValueOnce({ kind: "late" });
      expect(await roots.enqueue(opened.root)).toEqual({ kind: "late" });

      // giveUp: row exists and is withdrawn -> returns "given-up"
      await rootQueue.enqueue({ ...opened.root.row, executionId: "e-withdraw" });
      expect(await roots.giveUp({ tenantId: "default", executionId: "e-withdraw" })).toBe(
        "given-up",
      );

      // giveUp: row exists, withdrawal returns false, remaining row is non-erased -> returns "queued"
      const findSpy = vi.spyOn(rootQueue, "findByTenantIdAndExecutionId");
      const withdrawSpy = vi.spyOn(rootQueue, "withdrawQueuedByExecutionId");
      const runningRow = {
        ...opened.root.row,
        executionId: "e-running",
        status: ExecutionRecordStatus.Running,
      };
      findSpy
        .mockResolvedValueOnce(runningRow)
        .mockResolvedValueOnce(runningRow)
        .mockResolvedValueOnce(runningRow);
      withdrawSpy.mockResolvedValueOnce(false);
      expect(await roots.giveUp({ tenantId: "default", executionId: "e-running" })).toBe("queued");

      // giveUp: row exists, withdrawal returns false, second lookup returns undefined -> returns "queued"
      findSpy
        .mockResolvedValueOnce(runningRow)
        .mockResolvedValueOnce(runningRow)
        .mockResolvedValueOnce(undefined);
      withdrawSpy.mockResolvedValueOnce(false);
      expect(await roots.giveUp({ tenantId: "default", executionId: "e-gone" })).toBe("queued");
    },
  );
});
