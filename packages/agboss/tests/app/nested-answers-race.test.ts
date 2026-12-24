/**
 * #333: two answers of one run given at the same moment on two instances, in the order the race brings, several rounds: whichever
 * instance moves the tree, the run ends, each effect is done once and each reply's spend is counted once (#727).
 * `nested-branches.test.ts` holds one order of this race still; here nothing is held.
 */
import { beforeEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import { ExecutionRecordRepository, ExecutionRecordStatus } from "../../src/index.js";
import { CostLedgerRepository } from "../../src/infrastructure/cost-ledger.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { PauseStatus } from "../../src/infrastructure/pause-record.js";
import {
  replyWith,
  testWith,
  type VirtualClock,
  type WorkflowFixtures,
} from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, usd } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { BranchesRootStart } from "./fixtures/nested-branches.fixture.js";
import {
  MapRootStart,
  SideBySideFarApplication,
  SideBySideNearApplication,
} from "./fixtures/nested-map.fixture.js";
import {
  nested,
  NestedFirstDto,
  NestedFirstInterpreter,
  NestedSecondDto,
  NestedSecondInterpreter,
  resetNested,
} from "./fixtures/nested-pauses.fixture.js";

sqliteFilePerTest();
beforeEach(resetNested);

const FIRST = "nested-first-external-task";
const SECOND = "nested-second-external-task";
const SIDE = "side-external-task";
const ROUNDS = [1, 2, 3];
/** How often a test lets the instances look at the tree before it reads the state as it is. */
const LOOKS = 6;

/** Two ready instances of one file and a run of `start` at its first pauses. */
async function paused(
  { apps, mockModel }: Pick<WorkflowFixtures, "apps" | "mockModel">,
  clock: VirtualClock,
  start: Class,
) {
  mockModel(NestedFirstInterpreter).respondWith(() =>
    replyWith(NestedFirstDto, { first: true }, { cost: usd(0.02) }),
  );
  mockModel(NestedSecondInterpreter).respondWith(() =>
    replyWith(NestedSecondDto, { second: false }, { cost: usd(0.03) }),
  );
  const [one, two] = apps as [TestApp, TestApp];
  await one.ready();
  await two.ready();
  const { executionId } = await execute(
    one,
    start,
    { orderId: "o-1" },
    { threadId: "side-by-side-1" },
  );
  /** The ids of the pauses of `target` that wait, once `count` do. */
  const waitingAt = async (target: string, count: number): Promise<string[]> => {
    for (let look = 0; ; look += 1) {
      const pauses = await one
        .resolve(PausedExecutionRepository)
        .findAllByTenantIdAndRootExecutionId("default", executionId);
      const ids = pauses
        .filter((pause) => pause.status === PauseStatus.Pending && pause.target === target)
        .map((pause) => pause.pauseId);
      if (ids.length === count) return ids;
      if (look === LOOKS) throw new Error(`${String(ids.length)} of ${target} wait`);
      await passLive(clock, seconds(31));
    }
  };
  const status = async () =>
    (await one.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId))
      ?.status;
  /** The run ended, and what its replies cost. */
  const ended = async (): Promise<number> => {
    for (
      let look = 0;
      look < LOOKS && (await status()) !== ExecutionRecordStatus.Answered;
      look += 1
    )
      await passLive(clock, seconds(31));
    expect(await status()).toBe(ExecutionRecordStatus.Answered);
    const today = {
      budget: "test-tenant-daily-budget",
      scope: BudgetScope.Tenant,
      key: "default",
      period: "2026-01-05",
    };
    return (await one.resolve(CostLedgerRepository).findUsageByCounter(today)).spent;
  };
  return { one, two, waitingAt, ended };
}

describe.each([
  ["on any instance", SideBySideFarApplication],
  ["in their parent's process", SideBySideNearApplication],
])("#333: two answers at the same moment on two instances, the children %s", (_, application) => {
  const test = testWith(application, { storage: "listed", instances: 2 });

  for (const round of ROUNDS) {
    test(`of a child that waits twice and a question beside it, round ${String(round)}`, async ({
      apps,
      mockModel,
      clock,
    }) => {
      const { one, two, waitingAt, ended } = await paused(
        { apps, mockModel },
        clock,
        BranchesRootStart,
      );
      const [first] = await waitingAt(FIRST, 1);
      const [side] = await waitingAt(SIDE, 1);

      await Promise.all([
        one.resume({ pauseId: String(first), reply: "yes" }),
        two.resume({ pauseId: String(side), decision: { side: true } }),
      ]);
      const [second] = await waitingAt(SECOND, 1);
      await one.resume({ pauseId: String(second), reply: "no" });

      expect(await ended()).toBeCloseTo(0.05, 9);
      expect(nested.effects).toEqual(["note", "between", "done"]);
    });

    test(`of two items of a map, at both questions, round ${String(round)}`, async ({
      apps,
      mockModel,
      clock,
    }) => {
      const { one, two, waitingAt, ended } = await paused({ apps, mockModel }, clock, MapRootStart);

      for (const target of [FIRST, SECOND]) {
        const [a, b] = await waitingAt(target, 2);
        await Promise.all([
          one.resume({ pauseId: String(a), reply: "yes" }),
          two.resume({ pauseId: String(b), reply: "yes" }),
        ]);
      }

      expect(await ended()).toBeCloseTo(0.1, 9);
      expect([...nested.effects].sort()).toEqual([
        "between",
        "between",
        "done",
        "done",
        "note",
        "note",
      ]);
    });
  }
});
