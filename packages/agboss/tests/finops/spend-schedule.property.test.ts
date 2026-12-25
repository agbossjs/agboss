/**
 * #1872: whatever happens to an execution, the ledger, its history and its turn say the same amount once it ended.
 * Random schedules: it waits for an approval, is answered, is handed over to another instance or parked and taken up
 * again while the approved call works, and is cancelled or finishes, at every site a step can be at.
 */
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { WorkflowFinishTextDto } from "../../src/dto/index.js";
import { ApplicationStoppingError, ExecutionStatus, InterruptMode } from "../../src/index.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import {
  callTool,
  replyWith,
  TestConcurrency,
  testWith,
  type VirtualClock,
} from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { seededProperties } from "../helpers/property-seed.js";
import { until } from "../helpers/until.js";
import { everywhere, keptTotals, lastSaved } from "./fixtures/kept-totals.js";
import {
  CashierAgent,
  charging,
  ChargeTool,
  QuoteTool,
  RestingBranchStart,
  RestingChildStart,
  RestingFarChildStart,
  RestingGrandchildStart,
  RestingSpendApplication,
  RestingStart,
} from "./fixtures/resting-spend.workflow.js";

const INSTANCES = 3;
const THREAD = "t-1872-schedule";
const SCHEDULES = 24;

/** What happens to the approved call while it works. */
enum Move {
  HandOver = "handed over",
  Park = "parked and taken up again",
}

/** How the execution ends. */
enum End {
  CancelledAtRest = "cancelled at its approval",
  CancelledAtWork = "cancelled at work",
  Finished = "finished",
}

const SITES = [
  { name: "the main path", start: RestingStart, paid: 11, isFar: false },
  { name: "a child", start: RestingChildStart, paid: 11, isFar: false },
  { name: "a grandchild", start: RestingGrandchildStart, paid: 21, isFar: false },
  { name: "a child on any instance", start: RestingFarChildStart, paid: 11, isFar: true },
  { name: "a branch", start: RestingBranchStart, paid: 11, isFar: false },
] as const;

const scheduleArbitrary = fc
  .record({
    site: fc.constantFrom(...SITES),
    moves: fc.array(fc.constantFrom(...Object.values(Move)), { maxLength: 4 }),
    end: fc.constantFrom(...Object.values(End)),
  })
  // an instance that handed over is gone: the last one keeps the execution
  .filter(({ moves }) => moves.filter((move) => move === Move.HandOver).length < INSTANCES);

const seed = seededProperties("spend-schedule.property.test.ts");
const schedules = fc.sample(scheduleArbitrary, { numRuns: SCHEDULES, seed });
const test = testWith(RestingSpendApplication, {
  concurrency: TestConcurrency.Real,
  instances: INSTANCES,
});

beforeEach(() => {
  charging.calls = 0;
  charging.ends = false;
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** Lets time pass until the approved call works for the `calls`th time. */
const atWork = (clock: VirtualClock, calls: number): Promise<void> =>
  until(
    async () => {
      if (charging.calls < calls) await clock.advance(seconds(1));
      return charging.calls === calls;
    },
    `the approved call at work for time ${String(calls)}`,
  );

/** The instance stops while the call works. */
async function handedOver(
  app: TestApp,
  clock: VirtualClock,
  run: Promise<unknown> | undefined,
): Promise<void> {
  // one it took over itself has no call that waits for its end
  const stopped =
    run === undefined
      ? Promise.resolve()
      : expect(run).rejects.toBeInstanceOf(ApplicationStoppingError);
  const closed = app.close();
  await passLive(clock, seconds(25));
  await closed;
  await stopped;
}

describe("#1872: the ledger, the history and the turn agree once an execution ended", () => {
  for (const [index, { site, moves, end }] of schedules.entries())
    test(`${String(index)}: ${[site.name, ...(end === End.CancelledAtRest ? [] : moves), end].join(", ")}`, async ({
      apps,
      clock,
      mockModel,
    }) => {
      const totals = keptTotals(THREAD);
      const [first] = apps;
      if (first === undefined) throw new Error("the test runs three instances");
      for (const each of apps) await each.ready();
      mockModel(CashierAgent)
        .thenReturn(callTool(QuoteTool, { text: "a quote" }))
        .thenReturn(callTool(ChargeTool, { text: "10 USD" }));
      const paused = await execute(first, site.start, { text: "go" }, { threadId: THREAD });
      expect(paused.status).toBe(ExecutionStatus.Paused);
      if (end === End.CancelledAtRest) {
        await first.cancel(THREAD);
        expect(await totals(first)).toEqual(everywhere(site.paid));
        return;
      }

      const left = [...apps];
      let app = first;
      let run: Promise<unknown> | undefined = app.resume(answerOf(paused, { approved: true }));
      await atWork(clock, 1);
      for (const move of moves) {
        const calls = charging.calls + 1;
        if (move === Move.HandOver) {
          await handedOver(app, clock, run);
          left.shift();
          const [next] = left;
          if (next === undefined) throw new Error("no instance is left");
          app = next;
          run = undefined;
        } else {
          await app.pause(THREAD, { mode: InterruptMode.Immediate });
          await passLive(clock, seconds(25));
          await run;
          run = app.unpause(THREAD);
        }
        await atWork(clock, calls);
      }

      if (end === End.CancelledAtWork) {
        await app.cancel(THREAD);
        await until(async () => {
          await clock.advance(seconds(1));
          return lastSaved()?.status === ExecutionHistoryStatus.Cancelled;
        }, "the cancelled record");
      } else {
        mockModel(CashierAgent).thenReturn(replyWith(WorkflowFinishTextDto, { text: "charged" }));
        charging.finish();
        await until(async () => {
          await clock.advance(seconds(1));
          return lastSaved()?.status === ExecutionHistoryStatus.Finished;
        }, "the finished record");
      }

      await run;

      expect(await totals(app)).toEqual(everywhere(site.paid + charging.calls));
    });
});
