/**
 * Unit tests for schedule reporting, build sync, row transitions, and SQLite row decoding (#1615).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ErasureKind } from "../../src/infrastructure/execution-erasure.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryScheduleRepository } from "../../src/infrastructure/in-memory-schedule.repository.js";
import {
  declaredRow,
  isLeftOpen,
  removedRow,
} from "../../src/infrastructure/schedule-declared-row.js";
import {
  latestDropped,
  leftBehind,
  openSlotOf,
} from "../../src/infrastructure/schedule-open-slots.js";
import { heldBy } from "../../src/infrastructure/schedule-reservation-steps.js";
import {
  byDueTime,
  erasedRow,
  evaluatedRow,
  heldRow,
  isClaimable,
  isWaiting,
  activeNamedRow,
  openReservation,
  type ScheduleRow,
} from "../../src/infrastructure/schedule-row.js";
import {
  commitStep,
  declareStep,
  pauseStep,
  resumeStep,
  type ScheduleTables,
} from "../../src/infrastructure/schedule-steps.js";
import type {
  ScheduleBuild,
  ScheduleRecord,
} from "../../src/infrastructure/schedule-store-types.js";
import {
  isSqliteImplementation,
  SqliteConnection,
} from "../../src/infrastructure/sqlite/sqlite-connection.js";
import { scheduleRowOf } from "../../src/infrastructure/sqlite/sqlite-schedule-rows.js";
import { SCHEDULES_ADDED } from "../../src/infrastructure/sqlite/sqlite-schedule-schema.js";
import { SqliteScheduleRepository } from "../../src/infrastructure/sqlite/sqlite-schedule.repository.js";
import { ScheduleOverlapPolicy } from "../../src/schedules/schedule-policies.js";
import { ScheduleSkipReason } from "../../src/schedules/schedule-plan.js";
import { reported, toldDormant, type ScheduleReport } from "../../src/schedules/schedule-report.js";
import { RETRY_REFUSED_EVERY, ScheduleSync } from "../../src/schedules/schedule-sync.js";
import { VirtualClock } from "../../src/testing/clock.js";
import {
  APPLICATION,
  at,
  definitionOf,
  dueAt,
  FIRE,
  KEY,
  MINUTELY,
  RESERVED,
} from "../../src/testing/contracts/schedule-data.js";
import type { BuildRef } from "../../src/turns/index.js";
import { minutes, ms } from "../../src/units/index.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { storeClockOf } from "../helpers/store-clock.js";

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
  const at =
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
  return { log: { info: at("info"), warn: at("warn"), error: at("error") }, entries };
}

const BUILD_1: ScheduleBuild = { buildId: "build-1", buildSequence: 1 };
const BUILD_2: ScheduleBuild = { buildId: "build-2", buildSequence: 2 };

const refOf = (buildSequence: number, buildId = `build-${String(buildSequence)}`): BuildRef => ({
  buildId,
  snapshotHash: `snap-${String(buildSequence)}`,
  buildSequence,
});

function baseRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    application: APPLICATION,
    ...definitionOf(),
    isPaused: false,
    build: BUILD_1,
    ...overrides,
  };
}

function baseRow(overrides: Partial<ScheduleRecord> = {}, token = 0): ScheduleRow {
  return { record: baseRecord(overrides), token };
}

function rawSqliteRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    application_name: APPLICATION,
    schedule_name: KEY.schedule,
    tenant_id: "t-1",
    workflow: "digest",
    start_name: "start",
    cadence_spec: MINUTELY,
    cadence_since: null,
    time_zone: "UTC",
    calendar_spec: "none",
    overlap_policy: ScheduleOverlapPolicy.Skip,
    is_enabled: 1,
    is_paused: 0,
    pause_reason: null,
    next_fire_at: at(0).getTime(),
    next_slot_at: at(0).getTime(),
    search_slot_at: null,
    search_until: null,
    passed_slot_at: null,
    passed_until: null,
    passed_cadence: null,
    passed_since: null,
    last_slot_at: null,
    dropped_slot_at: null,
    last_fired_at: null,
    active_execution_id: null,
    buffered_slot_at: null,
    reserved_slot_at: null,
    reserved_execution_id: null,
    reserved_tenant_id: null,
    reserved_is_held: null,
    reserved_is_given_up: null,
    reserved_skipped: null,
    reserved_uncounted: null,
    build_id: null,
    build_sequence: null,
    takeover_build_id: null,
    takeover_build_sequence: null,
    takeover_at: null,
    resumed_at: null,
    resumed_catches_up: null,
    claim_instance_id: null,
    claim_token: 0,
    claim_until: null,
    erased_at: null,
    ...overrides,
  };
}

function emptyTables(rows: readonly ScheduleRow[] = []): ScheduleTables {
  const byName = new Map(rows.map((row) => [row.record.schedule, row]));
  return {
    rowsOf: () => [...byName.values()],
    rowAt: (key) => byName.get(key.schedule),
    save: (row) => {
      byName.set(row.record.schedule, row);
    },
    firedAt: () => undefined,
    saveFire: () => undefined,
    isErasedTenant: () => false,
    isErasedTree: () => false,
  };
}

describe("schedule-report", () => {
  const reportOf = (overrides: Partial<ScheduleReport> = {}): ScheduleReport => ({
    schedule: "nightly",
    tenantId: "t-1",
    workflow: "digest",
    start: "start",
    skipped: {},
    window: undefined,
    ...overrides,
  });

  it("logs skips at info without misfire and warn with misfire, with exact wording and separator", () => {
    const { log, entries } = fullRecordingLog();
    reported(
      log,
      reportOf({
        skipped: {
          [ScheduleSkipReason.NonWorking]: 2,
          [ScheduleSkipReason.Dropped]: 1,
          [ScheduleSkipReason.Erased]: 3,
        },
      }),
    );
    expect(entries).toEqual([
      {
        level: "info",
        code: "schedule.slots-skipped",
        message:
          "nightly: slots that start nothing: 2 outside working time, 1 the schedule was disabled, moved or given other slots, 3 the data of its execution was erased",
        tenantId: "t-1",
        attributes: {
          schedule: "nightly",
          [ScheduleSkipReason.NonWorking]: 2,
          [ScheduleSkipReason.Dropped]: 1,
          [ScheduleSkipReason.Erased]: 3,
        },
      },
    ]);

    entries.length = 0;
    reported(log, reportOf({ skipped: { [ScheduleSkipReason.Misfire]: 1 } }));
    expect(entries[0]).toMatchObject({
      level: "warn",
      code: "schedule.slots-skipped",
      message: "nightly: slots that start nothing: 1 too late for the misfire policy",
    });
  });

  it("logs uncounted slots with tenantId and schedule attribute", () => {
    const { log, entries } = fullRecordingLog();
    reported(log, reportOf({ uncounted: { from: at(0), until: at(2), cadence: "every moon" } }));
    expect(entries).toEqual([
      {
        level: "warn",
        code: "schedule.slots-skipped",
        message:
          "nightly: its slots after 2026-01-05T09:00:00.000Z up to 2026-01-05T09:02:00.000Z start nothing: they are of a cadence this build cannot read (every moon), so how many is not known",
        tenantId: "t-1",
        attributes: { schedule: "nightly" },
      },
    ]);
  });

  it("logs dormancy for no-raw-slot, calendar-goes-back, and search window with and without duration", () => {
    const { log, entries } = fullRecordingLog();
    reported(log, reportOf({ dormant: { none: "no-raw-slot" } }));
    expect(entries[0]).toEqual({
      level: "warn",
      code: "schedule.no-more-slots",
      message: "nightly: its cadence has no slot left",
      tenantId: "t-1",
    });

    entries.length = 0;
    reported(
      log,
      reportOf({ dormant: { none: "calendar-goes-back", checkedUntil: at(3).getTime() } }),
    );
    expect(entries[0]).toEqual({
      level: "warn",
      code: "schedule.dormant-no-working-slot",
      message:
        "nightly is dormant: its calendar answered an instant before 2026-01-05T09:03:00.000Z, the slot it was asked about — it is looked at again after a change of the schedule or of its calendar, or a resume",
      tenantId: "t-1",
    });

    entries.length = 0;
    toldDormant(log, {
      schedule: "nightly",
      tenantId: "t-1",
      dormant: { none: "calendar-goes-back" },
      window: undefined,
    });
    expect(entries[0]?.message).toContain(new Date(0).toISOString());

    entries.length = 0;
    reported(log, reportOf({ dormant: { none: "no-slot-within-window" }, window: undefined }));
    expect(entries[0]).toEqual({
      level: "warn",
      code: "schedule.dormant-no-working-slot",
      message:
        "nightly is dormant: its calendar leaves no slot open within its search window (calendarSearchWindow) of the next one — it is looked at again after a change of the schedule or of its calendar, or a resume",
      tenantId: "t-1",
    });

    entries.length = 0;
    reported(log, reportOf({ dormant: { none: "no-slot-within-window" }, window: minutes(15) }));
    expect(entries[0]?.message).toContain("within 15 min (calendarSearchWindow)");
  });
});

describe("schedule-sync", () => {
  function syncWorld(initialRows: readonly ScheduleRow[] = []) {
    const clock = new VirtualClock(at(0));
    const db = new InMemoryDatabase();
    for (const row of initialRows)
      db.schedules.set(JSON.stringify([row.record.application, row.record.schedule]), row);
    const store = new InMemoryScheduleRepository(db, storeClockOf(clock));
    const { log, entries } = fullRecordingLog();
    const liveBuilds = vi.fn(() =>
      Promise.resolve([{ ...refOf(1), instances: 1, canaryInstances: 0 }]),
    );
    const onDropped = vi.fn();
    const makeSync = (
      own: BuildRef,
      names: readonly string[],
      defs: () => Promise<readonly ReturnType<typeof definitionOf>[]>,
    ) =>
      new ScheduleSync({
        builds: { application: APPLICATION, ref: () => own, liveBuilds },
        store,
        names,
        definitions: defs,
        clock,
        log,
        onDropped,
      });
    return { clock, db, store, entries, liveBuilds, onDropped, makeSync };
  }

  it("treats same buildId with different sequence or undefined build as foreign, and skips liveBuilds when no row is above", async () => {
    const { store, liveBuilds, makeSync } = syncWorld([
      baseRow({ schedule: "other-seq", build: { buildId: "build-1", buildSequence: 2 } }),
      baseRow({ schedule: "no-build", build: undefined }),
    ]);
    const sync = makeSync(refOf(1), ["own"], () =>
      Promise.resolve([definitionOf({ schedule: "own" })]),
    );
    await sync.run();
    expect(liveBuilds).toHaveBeenCalledTimes(1);

    const sameSeqDiffId = makeSync(refOf(1, "other-id"), ["own"], () =>
      Promise.resolve([definitionOf({ schedule: "own" })]),
    );
    await sameSeqDiffId.run();
    expect((await store.list(APPLICATION)).map((r) => r.build?.buildId)).toContain("other-id");
    // no row strictly above sequence 1: liveBuilds is not called again
    expect(liveBuilds).toHaveBeenCalledTimes(1);
  });

  it("does not re-declare when disabled non-reserved rows belong to another build, and does re-declare when erased or missing", async () => {
    const { clock, db, store, makeSync } = syncWorld();
    const declare = vi.spyOn(store, "declare");
    const sync = makeSync(refOf(1), ["a", "b"], () =>
      Promise.resolve([definitionOf({ schedule: "a" }), definitionOf({ schedule: "b" })]),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(1);

    // disabled, non-erased, non-reserved row owned by another build is not live
    db.schedules.set(
      JSON.stringify([APPLICATION, "idle-other"]),
      baseRow({
        schedule: "idle-other",
        isEnabled: false,
        reserved: undefined,
        build: BUILD_2,
      }),
    );
    // erased row owned by another build with no reservation is not live
    db.schedules.set(
      JSON.stringify([APPLICATION, "erased-other"]),
      baseRow({
        schedule: "erased-other",
        isEnabled: true,
        erasedAt: at(0),
        reserved: undefined,
        build: BUILD_2,
      }),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(1);

    // disabled row owned by another build WITH a reservation IS live
    db.schedules.set(
      JSON.stringify([APPLICATION, "idle-other"]),
      baseRow({
        schedule: "idle-other",
        isEnabled: false,
        reserved: RESERVED,
        build: BUILD_2,
      }),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(2);

    // one erased own row beside a non-erased own row triggers retry after RETRY_REFUSED_EVERY
    const rowA = db.schedules.get(JSON.stringify([APPLICATION, "a"]));
    if (rowA !== undefined)
      db.schedules.set(JSON.stringify([APPLICATION, "a"]), {
        ...rowA,
        record: { ...rowA.record, erasedAt: at(0) },
      });
    await clock.advance(RETRY_REFUSED_EVERY);
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(3);
  });

  it("handles two distinct builds above own sequence and re-declares when own schedule is held by another build", async () => {
    const { db, store, liveBuilds, makeSync } = syncWorld([
      baseRow({ schedule: "s2", build: { buildId: "build-2", buildSequence: 2 } }),
      baseRow({ schedule: "s3", build: { buildId: "build-3", buildSequence: 3 } }),
    ]);
    const declare = vi.spyOn(store, "declare");
    const sync = makeSync(refOf(1), ["a"], () =>
      Promise.resolve([definitionOf({ schedule: "a" })]),
    );
    liveBuilds.mockResolvedValue([{ ...refOf(1), instances: 1, canaryInstances: 0 }]);
    await sync.run();
    expect(declare).toHaveBeenCalledWith(APPLICATION, expect.any(Array), BUILD_1, {
      rolledBack: [
        { buildId: "build-2", buildSequence: 2 },
        { buildId: "build-3", buildSequence: 3 },
      ],
    });

    // a row named "a" moved to build-2 with isEnabled: false and no reservation must still be treated as unheld
    db.schedules.set(
      JSON.stringify([APPLICATION, "a"]),
      baseRow({ schedule: "a", isEnabled: false, build: BUILD_2 }),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(2);
  });

  it("re-declares when a live row has a different buildId, a different buildSequence, or no build", async () => {
    const { db, store, makeSync } = syncWorld();
    const declare = vi.spyOn(store, "declare");
    const sync = makeSync(refOf(1), ["own"], () =>
      Promise.resolve([definitionOf({ schedule: "own" })]),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(1);

    // same buildId, different buildSequence (<= own so no rollback lookup is needed)
    const foreignKey = JSON.stringify([APPLICATION, "foreign"]);
    db.schedules.set(
      foreignKey,
      baseRow({ schedule: "foreign", build: { buildId: "build-1", buildSequence: 0 } }),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(2);

    // different buildId, same buildSequence
    db.schedules.set(
      foreignKey,
      baseRow({ schedule: "foreign", build: { buildId: "other-id", buildSequence: 1 } }),
    );
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(3);

    // undefined build on a live row
    db.schedules.set(foreignKey, baseRow({ schedule: "foreign", build: undefined }));
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(4);
  });

  it("reports dropped slot without rest, with uncountable rest missing cadence, and logs tenant-erased wording", async () => {
    const { store, entries, onDropped, makeSync } = syncWorld();
    vi.spyOn(store, "declare")
      .mockResolvedValueOnce({
        takenOver: [],
        refused: ["erased-one"],
        dropped: [
          { schedule: "no-rest", tenantId: "t-1", slotAt: at(0) },
          {
            schedule: "unknown-cadence",
            tenantId: "t-1",
            slotAt: at(0),
            rest: { until: at(2), cadence: "every moon" },
          },
        ],
      })
      .mockResolvedValueOnce({
        takenOver: [],
        refused: ["erased-one"],
        dropped: [],
      });
    const sync = makeSync(refOf(1), ["erased-one"], () => Promise.resolve([]));
    await sync.run();

    expect(onDropped).toHaveBeenCalledTimes(1);
    expect(onDropped).toHaveBeenCalledWith("no-rest", 1);
    expect(entries.find((e) => e.message.includes("no-rest"))).toMatchObject({
      code: "schedule.slot-dropped",
      attributes: { schedule: "no-rest", dropped: 1 },
    });
    expect(entries.find((e) => e.message.includes("unknown-cadence"))).toMatchObject({
      code: "schedule.slot-dropped",
      attributes: { schedule: "unknown-cadence" },
    });
    expect(entries.find((e) => e.code === "schedule.tenant-erased")?.message).toBe(
      "erased-one: its tenant's data was erased — the schedule does not run until the tenant is readmitted",
    );
    const unknownAttrs = entries.find((e) => e.message.includes("unknown-cadence"))?.attributes;
    expect(unknownAttrs).not.toHaveProperty("dropped");
  });

  it("does not report dropped count or crash when rest is missing from an uncounted drop", async () => {
    const { store, entries, makeSync } = syncWorld();
    vi.spyOn(store, "declare").mockResolvedValueOnce({
      takenOver: [],
      refused: [],
      dropped: [
        {
          schedule: "uncounted-no-cadence",
          tenantId: "t-1",
          slotAt: at(0),
          rest: { until: at(2), cadence: "unknown" },
        },
        {
          schedule: "uncounted-undefined-cadence",
          tenantId: "t-1",
          slotAt: at(0),
          rest: { until: at(2), cadence: undefined as unknown as string },
        },
      ],
    });
    const sync = makeSync(refOf(1), [], () => Promise.resolve([]));
    await sync.run();
    expect(entries[0]?.message).toContain("of a cadence this build cannot read (unknown)");
    expect(entries[1]?.message).toContain("of a cadence this build cannot read ()");
  });

  it("skips refused schedules in expected check so a refused schedule does not loop declarations", async () => {
    const { store, makeSync } = syncWorld();
    const declare = vi.spyOn(store, "declare").mockResolvedValueOnce({
      takenOver: [],
      refused: ["refused-s"],
      dropped: [],
    });
    const sync = makeSync(refOf(1), ["refused-s"], () =>
      Promise.resolve([definitionOf({ schedule: "refused-s" })]),
    );
    await sync.run();
    // before RETRY_REFUSED_EVERY has elapsed, refused-s must be excluded from expected
    await sync.run();
    expect(declare).toHaveBeenCalledTimes(1);
  });
});

describe("sqlite-schedule-rows and sqlite-schedule-schema", () => {
  it("decodes reserved_skipped NULL as empty object and partial column pairs as undefined", () => {
    const decoded = scheduleRowOf(
      rawSqliteRow({
        reserved_slot_at: at(0).getTime(),
        reserved_execution_id: "e-1",
        reserved_skipped: null,
        build_id: "build-1",
        build_sequence: null,
        takeover_build_id: "build-2",
        takeover_build_sequence: 2,
        takeover_at: null,
        passed_until: at(1).getTime(),
        passed_cadence: null,
        search_slot_at: at(0).getTime(),
        search_until: null,
      }),
    );
    expect(decoded.record.reserved?.skipped).toEqual({});
    expect(decoded.record.build).toBeUndefined();
    expect(decoded.record.takeover).toBeUndefined();
    expect(decoded.record.passedRest).toBeUndefined();
    expect(decoded.record.search).toBeUndefined();

    const decodedOtherHalf = scheduleRowOf(
      rawSqliteRow({
        build_id: null,
        build_sequence: 1,
        takeover_build_id: null,
        takeover_build_sequence: 2,
        takeover_at: at(0).getTime(),
        passed_until: null,
        passed_cadence: MINUTELY,
        search_slot_at: null,
        search_until: at(1).getTime(),
        reserved_slot_at: at(0).getTime(),
        reserved_execution_id: null,
      }),
    );
    expect(decodedOtherHalf.record.build).toBeUndefined();
    expect(decodedOtherHalf.record.takeover).toBeUndefined();
    expect(decodedOtherHalf.record.passedRest).toBeUndefined();
    expect(decodedOtherHalf.record.search).toBeUndefined();
    expect(decodedOtherHalf.record.reserved).toBeUndefined();

    const decodedNoSlotAt = scheduleRowOf(
      rawSqliteRow({
        reserved_slot_at: null,
        reserved_execution_id: "e-1",
      }),
    );
    expect(decodedNoSlotAt.record.reserved).toBeUndefined();
  });

  it("names schedule and row id in errors when decoding malformed JSON or row", () => {
    expect(() => scheduleRowOf({ invalid: true })).toThrow(/^a stored schedule is not readable:/);
    expect(() =>
      scheduleRowOf(
        rawSqliteRow({
          schedule_name: "bad-skipped",
          reserved_slot_at: at(0).getTime(),
          reserved_execution_id: "e-1",
          reserved_skipped: "{not-json",
        }),
      ),
    ).toThrow(
      /^a stored schedule is not readable \(schedule bad-skipped\): the text is not valid JSON$/,
    );
    expect(() =>
      scheduleRowOf(
        rawSqliteRow({
          schedule_name: "bad-uncounted",
          reserved_slot_at: at(0).getTime(),
          reserved_execution_id: "e-1",
          reserved_uncounted: "{not-json",
        }),
      ),
    ).toThrow(
      /^a stored schedule is not readable \(schedule bad-uncounted\): the text is not valid JSON$/,
    );
  });

  it("adds upgrade columns with their exact SQLite types and pings through connection", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "sched-types-")), "agboss.sqlite");
    const connection = new SqliteConnection({ kind: "sqlite", path });
    onTestFinished(() => {
      connection.onDestroy();
    });
    const store = new SqliteScheduleRepository(connection, storeClockOf(new VirtualClock(at(0))));
    expect(isSqliteImplementation(store)).toBe(true);
    const pingPromise = store.ping();
    expect(pingPromise).toBeInstanceOf(Promise);
    await pingPromise;

    const raw = new DatabaseSync(path);
    for (const [table, column] of SCHEDULES_ADDED)
      raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    raw.close();

    const reopened = new SqliteConnection({ kind: "sqlite", path });
    onTestFinished(() => {
      reopened.onDestroy();
    });
    const store2 = new SqliteScheduleRepository(reopened, storeClockOf(new VirtualClock(at(0))));
    await store2.ping();

    const inspect = new DatabaseSync(path, { readOnly: true });
    const cols = inspect.prepare("PRAGMA table_info(agboss_schedules)").all();
    inspect.close();
    const expectedAdded = [
      ["agboss_schedules", "cadence_since", "INTEGER"],
      ["agboss_schedules", "passed_since", "INTEGER"],
      ["agboss_schedules", "reserved_is_given_up", "INTEGER"],
      ["agboss_schedules", "reserved_uncounted", "TEXT"],
    ] as const;
    expect(SCHEDULES_ADDED).toEqual(expectedAdded);
    for (const [, name, type] of expectedAdded)
      expect(cols.find((c) => c.name === name)?.type).toBe(type);
  });
});

describe("schedule-row, schedule-open-slots, schedule-declared-row, schedule-steps, schedule-reservation-steps", () => {
  it("schedule-row handles erased activity, waiting buffered slot, claimable default except, ordering, tokens, and erased rows", () => {
    expect(isWaiting(baseRecord({ erasedAt: at(0), nextFireAt: at(0) }), at(1))).toBe(false);
    expect(
      isWaiting(
        baseRecord({
          nextFireAt: undefined,
          bufferedSlotAt: at(0),
          activeExecutionId: "run-1",
        }),
        at(1),
      ),
    ).toBe(false);
    expect(
      isWaiting(
        baseRecord({
          nextFireAt: at(0),
          activeExecutionId: "run-1",
        }),
        at(1),
      ),
    ).toBe(true);
    expect(isClaimable(baseRow({ schedule: "Stryker was here" }), { build: BUILD_1 }, at(1))).toBe(
      true,
    );

    const a = baseRow({ schedule: "alpha", nextFireAt: at(0) });
    const b = baseRow({ schedule: "beta", nextFireAt: at(0) });
    const c = baseRow({ schedule: "gamma", nextFireAt: at(2) });
    expect([b, a].sort(byDueTime(at(5))).map((r) => r.record.schedule)).toEqual(["alpha", "beta"]);
    expect([a, b].sort(byDueTime(at(5))).map((r) => r.record.schedule)).toEqual(["alpha", "beta"]);
    expect([c, a].sort(byDueTime(at(5))).map((r) => r.record.schedule)).toEqual(["alpha", "gamma"]);
    expect(byDueTime(at(5))(a, a)).toBe(1);

    expect(
      openReservation(baseRow({ reserved: RESERVED }), {
        executionId: RESERVED.executionId,
        slotAt: at(1),
      }),
    ).toEqual(RESERVED);

    const evaluated = evaluatedRow(baseRow({ lastSlotAt: undefined }, 4), {
      ...dueAt(1),
      activeExecutionId: undefined,
      bufferedSlotAt: undefined,
      fired: { ...FIRE, firedAt: at(0) },
    });
    expect(evaluated.token).toBe(5);
    expect(evaluated.record.lastSlotAt).toEqual(at(0));

    const sameInstantA = at(2);
    const sameInstantB = new Date(at(2).getTime());
    const evaluatedSame = evaluatedRow(baseRow({ lastSlotAt: sameInstantA }, 1), {
      ...dueAt(3),
      activeExecutionId: undefined,
      bufferedSlotAt: undefined,
      lastSlotAt: sameInstantB,
    });
    expect(evaluatedSame.record.lastSlotAt).toBe(sameInstantA);

    expect(heldRow(baseRow({ isPaused: true, reserved: undefined }))).toBeUndefined();
    expect(heldRow(baseRow({ isPaused: true, reserved: RESERVED }, 7))?.token).toBe(8);
    expect(
      activeNamedRow(baseRow({ activeExecutionId: "old" }, 3), {
        tenantId: "t-1",
        executionId: "new",
        instead: "old",
      })?.token,
    ).toBe(4);
    expect(
      erasedRow(
        baseRow({ tenantId: "other", reserved: { ...RESERVED, tenantId: "t-1" } }, 2),
        "t-1",
        at(1),
      )?.token,
    ).toBe(3);
    expect(
      erasedRow(
        baseRow({ tenantId: "other", reserved: { ...RESERVED, tenantId: "other" } }, 2),
        "t-1",
        at(1),
      ),
    ).toBeUndefined();
    expect(erasedRow(baseRow({ tenantId: "t-1" }, 2), "t-1", at(1))?.token).toBe(3);
  });

  it("schedule-open-slots handles missing slots, undefined cadenceSince, equal dropped slotAt, and disabled leftBehind", () => {
    expect(
      openSlotOf(baseRecord({ nextSlotAt: undefined, search: undefined }), at(5)),
    ).toBeUndefined();
    expect(openSlotOf(baseRecord({ nextSlotAt: at(0), cadenceSince: undefined }), at(2))).toEqual({
      slotAt: at(0),
      rest: { until: at(2), cadence: MINUTELY, since: undefined },
    });
    const d1 = at(1);
    const d2 = new Date(at(1).getTime());
    expect(
      latestDropped(baseRecord({ droppedSlotAt: d1 }), [
        { schedule: "s", tenantId: "t-1", slotAt: d2 },
      ]),
    ).toBe(d1);
    expect(leftBehind(baseRecord({ isEnabled: false, passedSlotAt: at(0) }), at(5))).toEqual([]);
  });

  it("schedule-declared-row covers opensEarlier, isOtherBuild, isWaiting, retimed, tokens, and isLeftOpen", () => {
    const declarer1 = { application: APPLICATION, build: BUILD_1, rolledBack: [], now: at(5) };
    const declarer2 = { application: APPLICATION, build: BUILD_2, rolledBack: [], now: at(5) };

    // nextFireAt undefined -> never opens earlier even when nextSlotAt is set
    expect(
      declaredRow(
        declarer1,
        baseRow({ nextFireAt: undefined, nextSlotAt: undefined }),
        definitionOf({ nextFireAt: undefined, nextSlotAt: at(10) }),
      ),
    ).toBeUndefined();

    // dormant row with search: only another build re-opens it
    const dormant = baseRow({ nextFireAt: undefined, nextSlotAt: undefined, build: BUILD_1 }, 1);
    const searchDef = definitionOf({
      nextFireAt: at(10),
      nextSlotAt: undefined,
      search: { slotAt: at(10), until: at(20) },
    });
    expect(declaredRow(declarer1, dormant, searchDef)).toBeUndefined();
    expect(declaredRow(declarer2, dormant, searchDef)?.row.record.search).toEqual({
      slotAt: at(10),
      until: at(20),
    });

    // dormant row with nextFireAt set and nextSlotAt undefined, search undefined -> does not open earlier
    expect(
      declaredRow(
        declarer2,
        dormant,
        definitionOf({ nextFireAt: at(10), nextSlotAt: undefined, search: undefined }),
      )?.row.record.nextFireAt,
    ).toBeUndefined();

    // same nextFireAt/search slotAt: not strictly earlier (distinct fields prove no overwrite)
    const withSearch = baseRow({
      nextFireAt: at(10),
      nextSlotAt: at(10),
      search: { slotAt: at(10), until: at(20) },
    });
    expect(
      declaredRow(
        declarer1,
        withSearch,
        definitionOf({
          nextFireAt: at(11),
          nextSlotAt: at(10),
          search: { slotAt: at(10), until: at(25) },
        }),
      ),
    ).toBeUndefined();
    expect(
      declaredRow(
        declarer1,
        baseRow({ nextFireAt: at(10), nextSlotAt: at(10), lastSlotAt: undefined }),
        definitionOf({ nextFireAt: at(10), nextSlotAt: at(11) }),
      ),
    ).toBeUndefined();

    // earlier slot with passedSlotAt set and search undefined -> keeps passedIn
    const withPassed = baseRow({
      nextFireAt: at(10),
      nextSlotAt: at(10),
      passedSlotAt: at(1),
      search: undefined,
    });
    expect(
      declaredRow(declarer1, withPassed, definitionOf({ nextFireAt: at(5), nextSlotAt: at(5) }))
        ?.row.record.passedSlotAt,
    ).toEqual(at(1));

    // earlier slot with passedSlotAt undefined and search undefined -> pulls openSlotOf (<= now) as passedSlotAt
    const waitingNoSearch = baseRow({
      nextFireAt: at(10),
      nextSlotAt: at(2),
      passedSlotAt: undefined,
      search: undefined,
    });
    expect(
      declaredRow(
        declarer1,
        waitingNoSearch,
        definitionOf({ nextFireAt: at(5), nextSlotAt: at(1) }),
      )?.row.record.passedSlotAt,
    ).toEqual(at(2));

    // earlier slot with passedSlotAt undefined and search set -> does NOT pull openSlotOf (<= now) as passedSlotAt
    const withSearchOnly = baseRow({
      nextFireAt: at(10),
      nextSlotAt: at(2),
      passedSlotAt: undefined,
      search: { slotAt: at(2), until: at(8) },
    });
    expect(
      declaredRow(
        declarer1,
        withSearchOnly,
        definitionOf({ nextFireAt: at(10), nextSlotAt: at(1) }),
      )?.row.record.passedSlotAt,
    ).toBeUndefined();

    // retimed with no open slot keeps passedSlotAt
    const retimedNoOpen = declaredRow(
      declarer1,
      baseRow({ nextSlotAt: at(10), passedSlotAt: at(1), build: BUILD_1 }, 3),
      definitionOf({ cadence: "every 120000 ms", nextFireAt: at(12), nextSlotAt: at(12) }),
    );
    expect(retimedNoOpen?.row.token).toBe(4);
    expect(retimedNoOpen?.row.record.passedSlotAt).toEqual(at(1));

    // begunAnew increments token strictly
    const moved = declaredRow(
      declarer1,
      baseRow({ tenantId: "t-1" }, 5),
      definitionOf({ tenantId: "t-2" }),
    );
    expect(moved?.row.token).toBe(6);

    // isLeftOpen checks both reserved !== undefined and !isBuiltBy
    expect(isLeftOpen(baseRow({ reserved: undefined, build: BUILD_1 }), declarer2)).toBe(false);
    expect(isLeftOpen(baseRow({ reserved: RESERVED, build: BUILD_2 }), declarer2)).toBe(false);
    expect(isLeftOpen(baseRow({ reserved: RESERVED, build: BUILD_1 }), declarer2)).toBe(true);
    expect(
      removedRow(baseRow({ isEnabled: false, reserved: undefined }), declarer1),
    ).toBeUndefined();
  });

  it("schedule-steps and schedule-reservation-steps handle erased tenant keep, invalid fired dates, and missing rows", () => {
    const tables = emptyTables([baseRow({ tenantId: "t-1", isEnabled: true, build: BUILD_1 })]);
    tables.isErasedTenant = () => true;
    const outcome = declareStep(
      tables,
      { application: APPLICATION, build: BUILD_1, rolledBack: [], now: at(0) },
      [definitionOf({ tenantId: "t-1" })],
    );
    expect(outcome.refused).toEqual([KEY.schedule]);
    expect(tables.rowAt(KEY)?.record.isEnabled).toBe(true);

    expect(() =>
      commitStep(
        emptyTables([baseRow({}, 1)]),
        { ...KEY, token: 1 },
        {
          ...dueAt(1),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
          fired: { slotAt: new Date(Number.NaN), executionId: "e-1", firedAt: at(0) },
        },
      ),
    ).toThrow(TypeError);
    expect(() =>
      commitStep(
        emptyTables([baseRow({}, 1)]),
        { ...KEY, token: 1 },
        {
          ...dueAt(1),
          activeExecutionId: undefined,
          bufferedSlotAt: undefined,
          fired: { slotAt: at(0), executionId: "e-1", firedAt: new Date(Number.NaN) },
        },
      ),
    ).toThrow(TypeError);

    expect(pauseStep(emptyTables(), KEY, undefined, "t-1")).toBe("unknown");
    expect(resumeStep(emptyTables(), KEY, false, at(0), "t-1")).toBe("unknown");
    expect(heldBy(emptyTables(), { ...KEY, token: 0 })).toBeUndefined();
  });

  it("in-memory repository orders rows, keeps ping as Promise, reports erasure shapes, and probes holdsDataOf", async () => {
    const clock = new VirtualClock(at(0));
    const db = new InMemoryDatabase();
    const store = new InMemoryScheduleRepository(db, storeClockOf(clock));
    const p = store.ping();
    expect(p).toBeInstanceOf(Promise);
    await p;

    await store.declare(APPLICATION, [
      definitionOf({ schedule: "zebra" }),
      definitionOf({ schedule: "alpha" }),
    ]);
    expect((await store.list(APPLICATION)).map((r) => r.schedule)).toEqual(["alpha", "zebra"]);

    const ownerDone = await store.eraseData({
      scope: { kind: ErasureKind.Owner, tenantId: "t-1", ownerId: "u-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(ownerDone).toEqual({
      erased: { agboss_schedule_fires: 0 },
      tombstoned: {},
      cleared: {},
      notSelected: ["agboss_schedules"],
    });

    const tenantDone1 = await store.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(tenantDone1.notSelected).toEqual([]);
    const firstErasedAt = db.scheduleErasedTenants.get("t-1");
    await clock.advance(ms(minutes(5)));
    await store.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "t-1" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });
    expect(db.scheduleErasedTenants.get("t-1")).toBe(firstErasedAt);

    expect(
      await store.holdsDataOf({
        tenantId: "t-1",
        rootExecutionId: "e-missing",
        executionIds: [],
      }),
    ).toBe(false);
    db.scheduleFires.set("k", {
      application: APPLICATION,
      schedule: "alpha",
      slotAt: at(0).getTime(),
      tenantId: "t-1",
      executionId: "e-present",
    });
    expect(
      await store.holdsDataOf({
        tenantId: "t-1",
        rootExecutionId: "e-present",
        executionIds: [],
      }),
    ).toBe(true);
  });
});
