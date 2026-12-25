/**
 * #1615: the rules of a schedule's row as a store outside the core gets them, from `@agboss/core/stores`: over rows that were
 * read before, with what the step saved written after it, at the time the store read. `scheduleContract` proves the rules
 * themselves on both built-in stores, which run the same functions.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimSchedulesStep,
  commitScheduleStep,
  declareSchedulesStep,
  erasedScheduleRow,
  giveUpScheduleStep,
  holdScheduleStep,
  isScheduleClaimable,
  isScheduleWaiting,
  pauseScheduleStep,
  reserveScheduleStep,
  resumeScheduleStep,
  type FiredSlot,
  type ScheduleDeclarer,
  type ScheduleRow,
  type ScheduleTables,
} from "../../src/stores/index.js";
import {
  APPLICATION,
  at,
  claimOf,
  definitionOf,
  FIRE,
  goingOn,
  KEY,
} from "../../src/testing/contracts/schedule-data.js";

/** The one row of a store, read before the step, and what the step saved. */
interface Noted extends ScheduleTables {
  readonly saved: ScheduleRow[];
  readonly fires: FiredSlot[];
}

const over = (row: ScheduleRow | undefined): Noted => {
  const saved: ScheduleRow[] = [];
  const fires: FiredSlot[] = [];
  return {
    saved,
    fires,
    rowsOf: () => (row === undefined ? [] : [row]),
    rowAt: () => row,
    save: (next) => {
      saved.push(next);
    },
    firedAt: () => undefined,
    saveFire: (_key, tenantId, { executionId }) => {
      fires.push({ tenantId, executionId });
    },
    isErasedTenant: () => false,
    isErasedTree: () => false,
  };
};

/** The row the step saved, for the next transaction to read. */
function savedBy(run: (tables: ScheduleTables) => unknown, row?: ScheduleRow): ScheduleRow {
  const tables = over(row);
  run(tables);
  const [next, ...more] = tables.saved;
  expect(more).toEqual([]);
  if (next === undefined) throw new Error("the step saved no row");
  return next;
}

const DECLARER: ScheduleDeclarer = {
  application: APPLICATION,
  build: undefined,
  rolledBack: [],
  now: at(0),
};

const declaredRow = (): ScheduleRow =>
  savedBy((tables) => declareSchedulesStep(tables, DECLARER, [definitionOf()]));

const claimedRow = (): ScheduleRow =>
  savedBy((tables) => claimSchedulesStep(tables, APPLICATION, claimOf(), at(0)), declaredRow());

const claimOn = (row: ScheduleRow) => ({ ...KEY, token: row.token });

describe("#1615: the steps of a schedule store outside the core", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("carry one slot from its declaration to the ledger, a transaction each", () => {
    const claimed = claimedRow();
    const reserved = savedBy(
      (tables) => reserveScheduleStep(tables, claimOn(claimed), FIRE),
      claimed,
    );
    const tables = over(reserved);

    const outcome = commitScheduleStep(
      tables,
      claimOn(claimed),
      goingOn(1, { activeExecutionId: "e-1", fired: { ...FIRE, firedAt: at(0) } }),
    );

    expect(outcome).toBe("committed");
    expect(tables.fires).toEqual([{ tenantId: "t-1", executionId: "e-1" }]);
    expect(tables.saved).toHaveLength(1);
    expect(tables.saved[0]?.record).toMatchObject({ lastSlotAt: at(0), activeExecutionId: "e-1" });
  });

  it("save nothing for a claim that a pause ended", () => {
    const claimed = claimedRow();
    const paused = savedBy((tables) => pauseScheduleStep(tables, KEY, "a reason"), claimed);
    const tables = over(paused);

    expect(reserveScheduleStep(tables, claimOn(claimed), FIRE)).toEqual({ kind: "claim-lost" });
    expect(giveUpScheduleStep(tables, claimOn(claimed))).toBe("claim-lost");
    expect(holdScheduleStep(tables, claimOn(claimed))).toBe("claim-lost");
    expect(tables.saved).toEqual([]);
  });

  it("answer unknown and save nothing when pause or resume names another tenant", () => {
    const paused = savedBy((tables) => pauseScheduleStep(tables, KEY, "a reason"), declaredRow());
    const tables = over(paused);

    expect(pauseScheduleStep(tables, KEY, "other", "t-2")).toBe("unknown");
    expect(resumeScheduleStep(tables, KEY, true, at(2), "t-2")).toBe("unknown");
    expect(tables.saved).toEqual([]);
  });

  it("say what waits and what may be claimed, a lifted pause and an erasure included", () => {
    const row = declaredRow();
    const paused = savedBy((tables) => pauseScheduleStep(tables, KEY, undefined), row);
    const resumed = savedBy((tables) => resumeScheduleStep(tables, KEY, false, at(2)), paused);
    const erased = erasedScheduleRow(resumed, "t-1", at(3));

    const seen = [row, paused, resumed, erased].map((one) =>
      one === undefined
        ? "none"
        : [isScheduleWaiting(one.record, at(3)), isScheduleClaimable(one, {}, at(3))],
    );
    expect(seen).toEqual([
      [true, true],
      [false, false],
      [true, true],
      [false, false],
    ]);
  });

  it("ask no clock and draw nothing at random: the time is the store's, as an argument", () => {
    const refuse = (what: string) => (): never => {
      throw new Error(`${what} was asked`);
    };
    vi.spyOn(Date, "now").mockImplementation(refuse("the wall clock"));
    vi.spyOn(performance, "now").mockImplementation(refuse("the process clock"));
    vi.spyOn(Math, "random").mockImplementation(refuse("chance"));
    vi.spyOn(crypto, "randomUUID").mockImplementation(refuse("chance"));

    const claimed = claimedRow();

    expect(claimed.claimedUntil).toEqual(at(1));
    expect(claimed.record.cadenceSince).toEqual(at(0));
  });
});
