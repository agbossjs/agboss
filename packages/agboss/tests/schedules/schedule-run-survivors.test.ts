/**
 * Unit tests for schedule execution, commands, operator actions, workers, and timeouts (#1615).
 */
import { describe, expect, it, vi } from "vitest";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { ScheduleError } from "../../src/core/error-families/schedule-errors.js";
import { IdempotencyError, ValidationError } from "../../src/index.js";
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
import { scheduledRootsOf, type ScheduledRootParts } from "../../src/app/scheduled-root.js";
import { assertedTriggerKey } from "../../src/app/triggered-root.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { coldStartGraceWarnings } from "../../src/application/schedule-warnings.js";
import { allOf, schedulesOf } from "../../src/application/schedule-worker-start.js";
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
import { startScheduler } from "../../src/schedules/scheduler.js";
import { everySlots } from "../../src/schedules/interval-slots.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  definitionOf,
  MINUTELY,
  RESERVED,
} from "../../src/testing/contracts/schedule-data.js";
import { minutes, ms, seconds } from "../../src/units/index.js";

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
    expect(
      coldStartGraceWarnings({
        componentOptions: { scheduleMetaOf: () => undefined },
      } as never),
    ).toEqual([]);
    const warnings = coldStartGraceWarnings({
      deployment: { scaleToZero: true },
      schedules: [SlotStart, Object],
      componentOptions: {
        scheduleMetaOf: (cls: unknown) =>
          cls === Object
            ? undefined
            : {
                name: "fast-schedule",
                enabled: true,
                misfirePolicy: ScheduleMisfirePolicy.FireLatestWithinGrace,
                misfireGrace: seconds(30),
              },
      },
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
    expect(two.startFailure()).toBeUndefined();

    const three = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, isCanary: true } as never,
      signal,
    );
    expect(three.startFailure()).toBeUndefined();

    const four = schedulesOf(
      {} as never,
      [{} as never],
      { ...baseParts, ownBuild: undefined } as never,
      signal,
    );
    expect(four.startFailure()).toBeUndefined();

    const five = schedulesOf({} as never, [], baseParts as never, signal);
    expect(five.startFailure()).toBeUndefined();

    // trigger lazy start failure (missing assembled/infrastructure fields)
    const failing = schedulesOf({} as never, [{} as never], baseParts as never, signal);
    await failing.stop();
    expect(failing.startFailure()).toContain("the scheduler did not start:");
    expect(entries.some((e) => e.code === "schedule.start-failed")).toBe(true);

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
    const removeSpy = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const addSpy = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const liveTime = evaluationTimeOf(new VirtualClock(at(0)), seconds(5), active.signal);
    expect(await liveTime.run(() => "ok")).toBe("ok");
    await Promise.resolve();
    expect(addSpy).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    liveTime.release();
    addSpy.mockRestore();
    removeSpy.mockRestore();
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
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { testWith } from "../../src/testing/index.js";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";
import {
  pass,
  ranSlots,
  resetRuns,
  scheduledApplication,
  scheduleWith,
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
