/**
 * #1615 AC4: `app.triggerScheduleNow` starts a run beside the slots. A repeated call under a key starts no second one, a run
 * started by hand takes no slot's place, the overlap policy waits for it, and a refusal started nothing. A schedule is a money
 * path: whatever fails after the run was queued is never told as a failure of the call.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { IdempotencyError, ScheduleError, ScheduleOverlapPolicy } from "../../src/index.js";
import { definedOf } from "../../src/infrastructure/clock.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { ScheduleRepository } from "../../src/infrastructure/schedule.repository.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import type { TestApp } from "../../src/testing/index.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";
import { logged, resetLogged } from "../helpers/log.js";
import {
  CONTROLLED,
  CONTROLLED_IDEMPOTENCY_VARIABLE,
  controlledApplication,
  tickedSchedule,
  ticks,
} from "./fixtures/controlled.application.js";
import {
  ended,
  pass,
  ranSlots,
  resetRuns,
  runs,
  SlotStart,
} from "./fixtures/firing.application.js";
import { onItsOwn } from "./support/on-its-own.js";

beforeEach(() => {
  resetRuns();
  resetLogged();
  ticks.length = 0;
  vi.stubEnv(CONTROLLED_IDEMPOTENCY_VARIABLE, "the-operator-key");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const NAME = "five-schedule";
const KEY = { idempotencyKey: "close-of-january" };
const slot = (time: string): string => `2026-01-05T${time}:00.000Z`;
const TWO = { instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }] };

const test = onItsOwn(() => controlledApplication(tickedSchedule()), TWO);

async function up(apps: readonly TestApp[]): Promise<TestApp> {
  for (const app of apps) await app.ready();
  return definedOf(apps[0], "the test runs two instances");
}

const statusIn = async (app: TestApp) =>
  definedOf((await app.listSchedules())[0], "the schedule is declared");

const rowsIn = (app: TestApp) => app.resolve(RootExecutionQueueRepository).countByStatus();

const refusalOf = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe("#1615 AC4: a run started by hand", () => {
  test("is queued and answered at once, runs on a worker, and its input knows that it is of no slot", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(12));
    const now = clock.now();

    const run = await asked.triggerScheduleNow(NAME, { actor: { id: "ops-7" } });

    expect(run).toMatchObject({
      ...{ workflow: "controlled-workflow", start: "slot-workflow-start", tenantId: "default" },
      ...{ status: "queued", deduplicated: false },
    });
    expect(ticks).toEqual([
      {
        ...{ scheduleName: NAME, scheduledFor: now, firedAt: now, timeZone: "UTC" },
        ...{ isBufferedCatchUp: false, isManual: true },
      },
    ]);
    await pass(clock, seconds(30));
    expect(runs.began.map(({ executionId }) => executionId)).toEqual([run.executionId]);
    expect(logged.filter(({ code }) => code === "schedule.triggered")).toMatchObject([
      {
        ...{ executionId: run.executionId, tenantId: "default" },
        attributes: { schedule: NAME, actorId: "ops-7" },
      },
    ]);

    await pass(clock, minutes(5));
    expect(ticks.slice(1).map(({ isManual }) => isManual)).toEqual([false]);
  });

  test("asked for at the very instant of a slot, both run", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    const first = clock.now().getTime();
    await clock.advance((Date.parse(slot("09:05")) - first) as never);
    expect(clock.now().toISOString()).toBe(slot("09:05"));

    const run = await asked.triggerScheduleNow(NAME);
    await pass(clock, minutes(1));

    expect(ranSlots()).toEqual([slot("09:05"), slot("09:05")]);
    expect(new Set(runs.began.map(({ executionId }) => executionId)).size).toBe(2);
    expect(runs.began.map(({ executionId }) => executionId)).toContain(run.executionId);
  });

  test("a paused schedule runs, and stays paused", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);

    await asked.triggerScheduleNow(NAME);
    await pass(clock, minutes(6));

    expect(runs.began).toHaveLength(1);
    expect(await statusIn(asked)).toMatchObject({ isPaused: true });
  });
});

describe("#1615 AC4: a repeated call", () => {
  test("under a key is answered the first run, in every state of it, and starts none", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));

    const first = await asked.triggerScheduleNow(NAME, KEY);
    const again = await asked.triggerScheduleNow(NAME, KEY);
    await pass(clock, seconds(30));
    const late = await asked.triggerScheduleNow(NAME, KEY);

    expect(first.deduplicated).toBe(false);
    expect(again).toEqual({ ...first, status: again.status, deduplicated: true });
    expect(late).toMatchObject({ executionId: first.executionId, deduplicated: true });
    expect(late.status).not.toBe("queued");
    await pass(clock, seconds(30));
    expect(runs.began).toHaveLength(1);
  });

  test("a day later, the key's own time over, it still starts none while the run is remembered", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);
    const first = await asked.triggerScheduleNow(NAME, KEY);
    await pass(clock, seconds(30));
    await clock.advance(hours(25));
    await pass(clock, seconds(10));

    const again = await asked.triggerScheduleNow(NAME, KEY);

    expect(again).toMatchObject({ executionId: first.executionId, deduplicated: true });
    await pass(clock, seconds(30));
    expect(runs.began).toHaveLength(1);
  });

  test("without a key it starts a second run", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));

    const first = await asked.triggerScheduleNow(NAME);
    const second = await asked.triggerScheduleNow(NAME);
    await pass(clock, seconds(30));

    expect(second.executionId).not.toBe(first.executionId);
    expect(runs.began).toHaveLength(2);
  });

  test("the key itself is in no row, and one that is no key is refused before anything is made", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    const enqueue = vi.spyOn(asked.resolve(RootExecutionQueueRepository), "enqueue");

    await asked.triggerScheduleNow(NAME, KEY);
    const [row] = definedOf(enqueue.mock.calls[0], "the run was queued");
    expect(row.scheduleSlotKey).toBe(
      `${CONTROLLED}:${NAME}:manual:${String(row.idempotencyKeyDigest)}`,
    );
    expect(JSON.stringify(row)).not.toContain(KEY.idempotencyKey);

    const refusal = await refusalOf(asked.triggerScheduleNow(NAME, { idempotencyKey: "" }));
    expect(refusal).toBeInstanceOf(IdempotencyError.InvalidKey);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(ticks).toHaveLength(1);
  });

  const two = onItsOwn(
    () => controlledApplication(tickedSchedule(), tickedSchedule({ name: "other-schedule" })),
    TWO,
  );
  two(
    "a key of another schedule, or of app.enqueue, is a conflict and starts nothing",
    async ({ apps, clock }) => {
      const asked = await up(apps);
      await pass(clock, seconds(10));
      await asked.triggerScheduleNow(NAME, KEY);
      const input = {
        ...{ scheduleName: "none", timeZone: "UTC" },
        ...{ scheduledFor: slot("09:00"), firedAt: slot("09:00") },
      };
      await asked.enqueue(SlotStart, input as never, { idempotencyKey: "an-order" });

      for (const call of [
        asked.triggerScheduleNow("other-schedule", KEY),
        asked.triggerScheduleNow(NAME, { idempotencyKey: "an-order" }),
        asked.enqueue(SlotStart, input as never, KEY),
      ])
        expect(await refusalOf(call)).toBeInstanceOf(IdempotencyError.KeyConflict);

      await pass(clock, seconds(30));
      expect(runs.began).toHaveLength(2);
    },
  );
});

describe("#1615 AC4: a run started by hand and the overlap policy", () => {
  test("a slot that comes due while it is going is skipped, and the one after it fires", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    runs.worksFor = minutes(7);

    const run = await asked.triggerScheduleNow(NAME);
    expect((await statusIn(asked)).activeExecutionId).toBe(run.executionId);
    await pass(clock, minutes(6));
    expect(runs.began).toHaveLength(1);
    await pass(clock, minutes(5));

    expect(ranSlots().slice(1)).toEqual([slot("09:10")]);
    await ended(clock);
  });

  const buffering = onItsOwn(
    () => controlledApplication(tickedSchedule({ overlapPolicy: ScheduleOverlapPolicy.BufferOne })),
    TWO,
  );
  buffering("under BufferOne the slot waits for it", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    runs.worksFor = minutes(7);
    await asked.triggerScheduleNow(NAME);

    await pass(clock, minutes(6));
    expect(runs.began).toHaveLength(1);
    expect(await statusIn(asked)).toMatchObject({ hasBufferedRun: true });
    await pass(clock, minutes(2));

    expect(ranSlots().slice(1)).toEqual([slot("09:05")]);
    await ended(clock);
  });

  test("beside a run that is going it starts, and the schedule still waits for the first one", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    runs.worksFor = minutes(20);
    await pass(clock, minutes(6));
    const [first] = runs.began;
    expect((await statusIn(asked)).activeExecutionId).toBe(first?.executionId);

    await asked.triggerScheduleNow(NAME);
    await pass(clock, seconds(30));

    expect(runs.began).toHaveLength(2);
    expect((await statusIn(asked)).activeExecutionId).toBe(first?.executionId);
    await ended(clock);
  });

  test("the store fails to name it: the call is answered, the log says what may happen", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    vi.spyOn(asked.resolve(ScheduleRepository), "nameActive").mockRejectedValue(
      new Error("the store is down"),
    );

    const run = await asked.triggerScheduleNow(NAME);

    expect(run.status).toBe("queued");
    expect(logged.filter(({ code }) => code === "schedule.trigger-unnamed")).toHaveLength(1);
    await pass(clock, seconds(30));
    expect(runs.began).toHaveLength(1);
  });
});

describe("#1615 AC4: what is not triggered", () => {
  const refused = async (app: TestApp, name: string, Refusal: new (...args: never[]) => Error) => {
    const before = await rowsIn(app);
    expect(await refusalOf(app.triggerScheduleNow(name))).toBeInstanceOf(Refusal);
    expect(await rowsIn(app)).toEqual(before);
  };

  test("a name nobody declared", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await refused(asked, "other-schedule", ScheduleError.Unknown);
  });

  const disabled = onItsOwn(() => controlledApplication(tickedSchedule({ enabled: false })), TWO);
  disabled("a disabled schedule", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await refused(asked, NAME, ScheduleError.Disabled);
  });

  test("one another build declared, which this one has not, or has for another tenant", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    const store = asked.resolve(ScheduleRepository);
    const row = definedOf((await store.list(CONTROLLED))[0], "declared");
    const newer = { buildId: "newer", buildSequence: 1_000 };
    await store.declare(
      CONTROLLED,
      [
        { ...row, tenantId: "t-2" },
        { ...row, schedule: "newer-schedule" },
      ],
      newer,
    );

    await refused(asked, NAME, ScheduleError.NotDeclared);
    await refused(asked, "newer-schedule", ScheduleError.NotDeclared);
  });

  test("one disabled while its input was made", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    const store = asked.resolve(ScheduleRepository);
    const real = store.list.bind(store);
    let looks = 0;
    vi.spyOn(store, "list").mockImplementation(async (application) => {
      looks += 1;
      const rows = await real(application);
      return looks === 1 ? rows : rows.map((row) => ({ ...row, isEnabled: false }));
    });

    await refused(asked, NAME, ScheduleError.Disabled);
    expect(ticks).toHaveLength(1);
  });

  test("one of another tenant, or moved while its input was made", async ({ apps, clock }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    expect(await refusalOf(asked.triggerScheduleNow(NAME, { tenantId: "t-2" }))).toBeInstanceOf(
      ScheduleError.Unknown,
    );

    const store = asked.resolve(ScheduleRepository);
    const real = store.list.bind(store);
    let looks = 0;
    vi.spyOn(store, "list").mockImplementation(async (application) => {
      looks += 1;
      const rows = await real(application);
      return looks === 1 ? rows : rows.map((row) => ({ ...row, tenantId: "t-2" }));
    });
    const before = await rowsIn(asked);
    expect(await refusalOf(asked.triggerScheduleNow(NAME, { tenantId: "default" }))).toBeInstanceOf(
      ScheduleError.Unknown,
    );
    expect(await rowsIn(asked)).toEqual(before);
    expect(ticks).toHaveLength(1);
  });
});

describe("#1615 AC4: the answer of the queue is lost", () => {
  const lost = () =>
    new StoreError.OutcomeUnknown({
      ...{ store: "TestStore", operation: "enqueue", source: StoreOutcomeSource.Transport },
      cause: new Error("connection reset"),
    });

  for (const options of [{}, KEY])
    test(`after the run was saved, ${"idempotencyKey" in options ? "under a key" : "without one"}: it is answered, and runs once`, async ({
      apps,
      clock,
    }) => {
      const asked = await up(apps);
      await pass(clock, seconds(10));
      const queue = asked.resolve(RootExecutionQueueRepository);
      const real = queue.enqueue.bind(queue);
      vi.spyOn(queue, "enqueue").mockImplementationOnce(async (row) => {
        await real(row);
        throw lost();
      });

      const run = await asked.triggerScheduleNow(NAME, options);
      await pass(clock, seconds(30));

      expect(runs.began.map(({ executionId }) => executionId)).toEqual([run.executionId]);
    });

  test("until the run was over and collected: the call says that it was accepted and has ended (#1689), and nothing else starts", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);
    const queue = asked.resolve(RootExecutionQueueRepository);
    const real = queue.enqueue.bind(queue);
    vi.spyOn(queue, "enqueue")
      .mockImplementationOnce(async (row) => {
        await real(row);
        throw lost();
      })
      .mockResolvedValueOnce({ kind: "ended" });

    const refusal = await refusalOf(asked.triggerScheduleNow(NAME, KEY));
    await pass(clock, minutes(2));

    expect(refusal).toBeInstanceOf(ExecutionError.AlreadyTerminal);
    expect(refusal).toMatchObject({ details: { wasAccepted: true } });
    expect(runs.began).toHaveLength(1);
  });

  test("without a key and with no answer to any look, the call rejects and the run is marked: it never starts", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);
    const queue = asked.resolve(RootExecutionQueueRepository);
    const real = queue.enqueue.bind(queue);
    const saved: (() => Promise<unknown>)[] = [];
    vi.spyOn(queue, "enqueue")
      .mockImplementationOnce((row) => {
        saved.push(() => real(row));
        return Promise.reject(lost());
      })
      .mockRejectedValueOnce(lost());

    expect(await refusalOf(asked.triggerScheduleNow(NAME))).toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    // the save lands after the call was refused
    for (const lands of saved) await lands();
    await pass(clock, minutes(2));

    expect(runs.began).toEqual([]);
  });
});

describe("#1615 AC4: the row of a run started by hand", () => {
  test("goes with the retention like any other: no reservation keeps it", async ({
    apps,
    clock,
  }) => {
    const asked = await up(apps);
    await pass(clock, seconds(10));
    await asked.pauseSchedule(NAME);
    const run = await asked.triggerScheduleNow(NAME);
    await pass(clock, seconds(30));
    const queue = asked.resolve(RootExecutionQueueRepository);
    expect(await queue.findByTenantIdAndExecutionId("default", run.executionId)).toBeDefined();

    await clock.advance(days(40));
    await queue.deleteExpiredBefore(clock.now(), []);

    expect(await queue.findByTenantIdAndExecutionId("default", run.executionId)).toBeUndefined();
  });
});
