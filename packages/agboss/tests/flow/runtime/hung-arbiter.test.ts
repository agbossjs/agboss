/**
 * #1877: a quorum's arbiter that runs past its timeout could not judge, which is no rejection: the launch fails with
 * `StepError.CodeTimeout`, as it fails with `StepError.Arbiter` for one that throws. A judge that hangs is of its
 * agent's own branch: the quorum goes on without it. What every branch paid is counted either way.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import {
  BranchStatus,
  CostLedgerRepository,
  ExecutionHistoryRepository,
  StepError,
} from "../../../src/index.js";
import {
  decideWith,
  replyWith,
  TestConcurrency,
  testWith,
  waitFor,
} from "../../../src/testing/index.js";
import type { TestApp } from "../../../src/testing/test-app.js";
import { seconds, usd } from "../../../src/units/index.js";
import { execute } from "../../helpers/flow.js";
import { until } from "../../helpers/until.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  check,
  HandledBranchStart,
  HungArbiter,
  HungArbiterApplication,
  HungArbiterSqliteApplication,
  HungJudge,
  HungOnlyArbiter,
  HungSeatArbiter,
  JudgedBranchStart,
  JudgedSkillsAgent,
  OneBranchStart,
  ReservedTripStart,
  ScoredFinish,
  ThreeBranchesStart,
  UnjudgedFinish,
} from "../fixtures/hung-arbiter.workflow.js";
import { ScoreDto } from "../fixtures/quorum-dtos.js";
import { TripBookingDesk } from "../fixtures/trip-undo-parts.js";
import {
  HirePanelAgent,
  RisksPanelAgent,
  SkillsPanelAgent,
} from "../fixtures/quorum-runtime-parts.js";

sqliteFilePerTest();

const REAL = { concurrency: TestConcurrency.Real } as const;
const STORES = [
  ["in memory", testWith(HungArbiterApplication, REAL)],
  ["on SQLite", testWith(HungArbiterSqliteApplication, { ...REAL, storage: "listed" })],
] as const;

const ANNA = { name: "Anna" };
const score = (value: number) => replyWith(ScoreDto, { score: value }, { cost: usd(1) });
const checked = decideWith({ fine: 1 }, { cost: usd(2) });

/** What the ledger took and the last history kept says, on whichever store. */
async function watched(app: TestApp) {
  await app.ready();
  const ledger = vi.spyOn(app.resolve(CostLedgerRepository), "saveAll");
  const saved = vi.spyOn(app.resolve(ExecutionHistoryRepository), "save");
  return () => ({
    ledger: ledger.mock.calls
      .flatMap(([, entries]) => entries.map(({ costUsd }) => costUsd))
      .reduce((sum, costUsd) => sum + costUsd, 0),
    history: saved.mock.calls.at(-1)?.[0].spend.totalUsd,
  });
}

let hung: Promise<void>;
beforeEach(() => {
  hung = new Promise((resolve) => (check.hung = resolve));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(STORES)("#1877: a check of a quorum that hangs, %s", (_name, test) => {
  test("the only candidate's arbiter: the launch fails with its timeout, not as a quorum missed", async ({
    app,
    mockModel,
    clock,
  }) => {
    const totals = await watched(app);
    mockModel(SkillsPanelAgent).thenReturn(score(7));
    mockModel(HungOnlyArbiter).thenReturn(checked);

    const failed = execute(app, OneBranchStart, ANNA).catch((error: unknown) => error);
    await hung;
    await clock.advance(seconds(6));

    const error = await failed;
    expect(error).toBeInstanceOf(StepError.CodeTimeout);
    expect(error).toMatchObject({ codeKind: "arbiter", codeName: "hung-only-arbiter" });
    expect(totals()).toEqual({ ledger: 3, history: 3 });
  });

  test("the join's .onError(StepError.CodeTimeout) takes it", async ({ app, mockModel, clock }) => {
    mockModel(SkillsPanelAgent).thenReturn(score(7));
    mockModel(HungOnlyArbiter).thenReturn(checked);

    const running = execute(app, HandledBranchStart, ANNA, { includeRecord: true });
    await Promise.race([hung, running]);
    await clock.advance(seconds(6));

    const result = await running;
    expect(result).toFinishWith(UnjudgedFinish, ANNA);
    expect(result.record?.lastError).toMatchObject({ code: "step.code-timeout" });
    expect(result.launches[0]?.branches).toMatchObject([
      { status: BranchStatus.Failed, error: { code: "step.code-timeout" } },
    ]);
    expect(result.spend.totalUsd).toBe(3);
  });

  test("one of three candidates' arbiter: the launch fails, though the two others would have met min", async ({
    app,
    mockModel,
    clock,
  }) => {
    const totals = await watched(app);
    mockModel(SkillsPanelAgent).thenReturn(score(7));
    mockModel(HungArbiter).thenReturn(checked);
    mockModel(HirePanelAgent).thenReturn(score(9));
    mockModel(RisksPanelAgent).thenReturn(waitFor(seconds(10)), score(6));

    const failed = execute(app, ThreeBranchesStart, ANNA).catch((error: unknown) => error);
    await hung;
    // all three at work at once: one hangs in its check, one answered, one still asks its model
    await until(
      () =>
        [HirePanelAgent, RisksPanelAgent].every((agent) => mockModel(agent).requests.length === 1),
      "both siblings at their models",
    );
    await clock.advance(seconds(6));

    const error = await failed;
    expect(error).toBeInstanceOf(StepError.CodeTimeout);
    expect(error).toMatchObject({ codeKind: "arbiter", codeName: "hung-arbiter" });
    // two answers and the check; the third agent's call was cut off with no price
    expect(totals()).toEqual({ ledger: 4, history: 4 });
  });

  test("a judge of one candidate's agent: its place stays empty, and the two others meet min", async ({
    app,
    mockModel,
    clock,
  }) => {
    const totals = await watched(app);
    mockModel(JudgedSkillsAgent).thenReturn(score(7));
    mockModel(HungJudge).thenReturn(checked);
    mockModel(HirePanelAgent).thenReturn(score(9));
    mockModel(RisksPanelAgent).thenReturn(waitFor(seconds(10)), score(6));

    const running = execute(app, JudgedBranchStart, ANNA);
    await Promise.race([hung, running]);
    await until(
      () =>
        [HirePanelAgent, RisksPanelAgent].every((agent) => mockModel(agent).requests.length === 1),
      "both siblings at their models",
    );
    await clock.advance(seconds(6));
    await clock.advance(seconds(6));

    const result = await running;
    expect(result).toFinishWith(ScoredFinish);
    expect(result.launches[0]?.branches).toMatchObject([
      { status: BranchStatus.Skipped, error: { code: "step.code-timeout" } },
      { status: BranchStatus.Finished },
      { status: BranchStatus.Finished },
    ]);
    expect(totals()).toEqual({ ledger: 5, history: 5 });
  });

  test("an arbiter of a reservation that can be undone: the launch fails, and each branch's is undone once", async ({
    app,
    mockModel,
    mockService,
    clock,
  }) => {
    const desk = mockService(TripBookingDesk);
    desk.reserve.mockImplementation((kind) => Promise.resolve(`${kind}-1`));
    mockModel(HungSeatArbiter).thenReturn(checked);

    const failed = execute(app, ReservedTripStart, { guest: "Anna" }).catch(
      (error: unknown) => error,
    );
    await Promise.race([hung, failed]);
    await until(() => desk.reserve.mock.calls.length === 2, "both reservations made");
    await clock.advance(seconds(6));

    expect(await failed).toBeInstanceOf(StepError.CodeTimeout);
    expect(desk.release.mock.calls.map(([id]) => id).sort()).toEqual(["room-1", "seat-1"]);
  });
});
