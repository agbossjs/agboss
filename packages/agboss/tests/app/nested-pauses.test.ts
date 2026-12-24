/**
 * #333, #1571: a parent's step that waits twice for one child — the child pauses in two steps, or twice in one — gets
 * the child's earlier answer again before the new one. It is matched by the pause it names, not by LangGraph's
 * interrupt id, which the floor (1.4.17) gives to every interrupt of a task: the child runs once per answer, each
 * reply's spend is counted once, no effect repeats, and the second pause waits for its own answer — also when the first
 * answer is delivered again, from another instance, at the same time or after the instance that took it went away.
 * They also hold that the run waits at that second pause at all: LangGraph's `next` leaves out a step that took a
 * resume and interrupted again, and 0.1.3, which read only `next`, ended such a run as failed (`isWaiting`).
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import {
  ExecutionRecordRepository,
  ExecutionRecordStatus,
  ExecutionStatus,
} from "../../src/index.js";
import type { ResumeRequest } from "../../src/app/types.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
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
import { until } from "../channels/fixtures/pause-scripts.js";
import { execute } from "../helpers/flow.js";
import { passLive } from "../helpers/live-time.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  heldAt,
  nested,
  NestedDirectStart,
  NestedFarApplication,
  NestedFarRootStart,
  NestedFirstDto,
  NestedFirstInterpreter,
  NestedNearApplication,
  NestedNearRootStart,
  NestedSecondDto,
  NestedSecondInterpreter,
  resetNested,
  type NestedStep,
} from "./fixtures/nested-pauses.fixture.js";

const file = sqliteFilePerTest();
beforeEach(resetNested);

const FIRST_COST = 0.02;
const SECOND_COST = 0.03;
const BOTH = FIRST_COST + SECOND_COST;
const EFFECTS = ["note", "between", "done"];
/** The tenant's counter of the test's day. */
const TODAY = {
  budget: "test-tenant-daily-budget",
  scope: BudgetScope.Tenant,
  key: "default",
  period: "2026-01-05",
};

/** The checkpoints of the tree without the note, as a deployment that never wrote it left them: the second step asks. */
function withoutNote(rootExecutionId: string): void {
  const database = new DatabaseSync(file.path);
  try {
    const rows = database
      .prepare("SELECT rowid AS id, checkpoint FROM checkpoints WHERE root_id = ?")
      .all(rootExecutionId) as { id: number; checkpoint: Uint8Array }[];
    for (const row of rows) {
      const parsed = JSON.parse(Buffer.from(row.checkpoint).toString("utf8")) as {
        channel_values?: { scope?: Record<string, unknown> };
      };
      Reflect.deleteProperty(parsed.channel_values?.scope ?? {}, "NestedNoteDto");
      database
        .prepare("UPDATE checkpoints SET checkpoint = ? WHERE rowid = ?")
        .run(Buffer.from(JSON.stringify(parsed)), row.id);
    }
  } finally {
    database.close();
  }
}

/** Two ready instances of one file, their replies priced, a run at its first pause, and what the queue was given. */
async function atFirstPause(
  { apps, mockModel }: Pick<WorkflowFixtures, "apps" | "mockModel">,
  start: Class,
) {
  mockModel(NestedFirstInterpreter).respondWith(() =>
    replyWith(NestedFirstDto, { first: true }, { cost: usd(FIRST_COST) }),
  );
  mockModel(NestedSecondInterpreter).respondWith(() =>
    replyWith(NestedSecondDto, { second: false }, { cost: usd(SECOND_COST) }),
  );
  const [one, two] = apps as [TestApp, TestApp];
  const queued: string[] = [];
  for (const app of [one, two]) {
    await app.ready();
    const queue = app.resolve(ChildExecutionQueueRepository);
    const save = queue.saveIfAbsent.bind(queue);
    vi.spyOn(queue, "saveIfAbsent").mockImplementation(async (row) => {
      const isSaved = await save(row);
      if (isSaved) queued.push(row.workflow);
      return isSaved;
    });
  }
  const paused = await execute(one, start, { orderId: "o-1" }, { threadId: "nested-1" });
  const { executionId } = paused;
  /** The pauses that wait now, read on the instance that stays. */
  const pending = async () => {
    const pauses = await one
      .resolve(PausedExecutionRepository)
      .findAllByTenantIdAndRootExecutionId("default", executionId);
    return pauses.filter((pause) => pause.status === PauseStatus.Pending);
  };
  /** The one pause that waits now. */
  const waiting = async (): Promise<string> => {
    const [pause, ...others] = await pending();
    if (pause === undefined || others.length > 0) throw new Error("not one pause waits");
    return pause.pauseId;
  };
  /** The other instance takes `answer` and goes away while `step`, which the answer led to, runs. */
  const lostAt = async (step: NestedStep, answer: ResumeRequest, clock: VirtualClock) => {
    const held = heldAt(step);
    const call = two.resume(answer).catch((error: unknown) => error);
    await held.started;
    const closing = two.close({ timeout: seconds(5) });
    await clock.advance(seconds(5));
    await closing;
    held.letGo();
    expect(await call).toMatchObject({ name: "ApplicationStoppingError" });
  };
  const passes = queued.splice(0);
  const spentToday = async (): Promise<number> =>
    (await one.resolve(CostLedgerRepository).findUsageByCounter(TODAY)).spent;
  return {
    ...{ one, two, executionId, pending, waiting, lostAt, spentToday, passes },
    /** The children queued since the last look: one row a pass. */
    queuedSince: (): readonly string[] => queued.splice(0),
  };
}

type Case = readonly [name: string, start: Class];
const ROOTS: readonly Case[] = [
  ["its root", NestedDirectStart],
  ["a middle workflow on any instance", NestedFarRootStart],
  ["a middle workflow in its root's process", NestedNearRootStart],
];

describe.each([
  ["on any instance", NestedFarApplication],
  ["in its parent's process", NestedNearApplication],
] as readonly Case[])("a child %s that pauses twice", (_place, application) => {
  const test = testWith(application, { instances: 2 });

  describe.each(ROOTS)("below %s", (_name, start) => {
    test("in two steps: one pass of each child an answer, each reply counted once", async ({
      apps,
      mockModel,
    }) => {
      const run = await atFirstPause({ apps, mockModel }, start);
      const first = await run.waiting();

      const atSecond = await run.two.resume({ pauseId: first, reply: "yes" });

      expect(atSecond.status).toBe(ExecutionStatus.Paused);
      expect(run.queuedSince()).toEqual(run.passes);
      const second = await run.waiting();
      expect(second).not.toBe(first);

      const done = await run.one.resume({ pauseId: second, reply: "no" });

      expect(done.output).toEqual({ done: "true, false" });
      expect(run.queuedSince()).toEqual(run.passes);
      expect(nested.effects).toEqual(EFFECTS);
      expect(done.spend.totalUsd).toBeCloseTo(BOTH, 9);
    });

    test("in one step, a missing input's ask and its question: the same", async ({
      apps,
      mockModel,
    }) => {
      const run = await atFirstPause({ apps, mockModel }, start);
      withoutNote(run.executionId);
      await run.two.resume({ pauseId: await run.waiting(), reply: "yes" });
      expect(run.queuedSince()).toEqual(run.passes);
      const ask = await run.waiting();

      const atQuestion = await run.one.resume(
        { pauseId: ask, decision: { ask: { note: "asked of the desk" } } },
        { actor: { id: "desk-lead" } },
      );

      expect(atQuestion.status).toBe(ExecutionStatus.Paused);
      expect(run.queuedSince()).toEqual(run.passes);
      const question = await run.waiting();
      expect(question).not.toBe(ask);

      const done = await run.two.resume({ pauseId: question, reply: "no" });

      expect(done.output).toEqual({ done: "true, false" });
      expect(run.queuedSince()).toEqual(run.passes);
      expect(nested.effects).toEqual(EFFECTS);
      expect(done.spend.totalUsd).toBeCloseTo(BOTH, 9);
    });

    test("the first answer delivered twice at once, and again later: the second pause keeps waiting", async ({
      apps,
      mockModel,
    }) => {
      const run = await atFirstPause({ apps, mockModel }, start);
      const first = { pauseId: await run.waiting(), reply: "yes" };

      const both = await Promise.allSettled([run.one.resume(first), run.two.resume(first)]);

      expect(both.map((one) => one.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(run.queuedSince()).toEqual(run.passes);
      const second = await run.waiting();
      for (const app of [run.one, run.two])
        await expect(app.resume(first)).rejects.toMatchObject({ code: "pause.closed" });
      expect(run.queuedSince()).toEqual([]);
      expect(await run.waiting()).toBe(second);

      const done = await run.two.resume({ pauseId: second, reply: "no" });

      expect(done.output).toEqual({ done: "true, false" });
      expect(run.queuedSince()).toEqual(run.passes);
      expect(nested.effects).toEqual(EFFECTS);
    });

    test("the instance that took the first answer goes away: another goes on to the second pause", async ({
      apps,
      mockModel,
      clock,
    }) => {
      const run = await atFirstPause({ apps, mockModel }, start);
      await run.lostAt("between", { pauseId: await run.waiting(), reply: "yes" }, clock);
      await until(async () => {
        await passLive(clock, seconds(31));
        return (await run.pending()).length > 0;
      });
      run.queuedSince();

      const done = await run.one.resume({ pauseId: await run.waiting(), reply: "no" });

      expect(done.output).toEqual({ done: "true, false" });
      expect(run.queuedSince()).toEqual(run.passes);
      expect(nested.effects).toEqual(EFFECTS);
      expect(done.spend.totalUsd).toBeCloseTo(BOTH, 9);
    });

    test("the instance that took the second answer goes away: another ends the run with it", async ({
      apps,
      mockModel,
      clock,
    }) => {
      const run = await atFirstPause({ apps, mockModel }, start);
      await run.one.resume({ pauseId: await run.waiting(), reply: "yes" });
      await run.lostAt("done", { pauseId: await run.waiting(), reply: "no" }, clock);
      const records = run.one.resolve(ExecutionRecordRepository);
      const statusNow = async () =>
        (await records.findByTenantIdAndRunId("default", run.executionId))?.status;
      await until(async () => {
        await passLive(clock, seconds(31));
        return (await statusNow()) === ExecutionRecordStatus.Answered;
      });

      expect(nested.effects).toEqual(EFFECTS);
    });
  });
});

describe("the spend of a reply to a step's second pause", () => {
  const test = testWith(NestedFarApplication, { instances: 2 });

  test("is in the ledger once, and the pass that takes the answer starts from it", async ({
    apps,
    mockModel,
  }) => {
    const run = await atFirstPause({ apps, mockModel }, NestedDirectStart);
    withoutNote(run.executionId);
    await run.two.resume({ pauseId: await run.waiting(), reply: "yes" });
    await run.one.resume(
      { pauseId: await run.waiting(), decision: { ask: { note: "asked of the desk" } } },
      { actor: { id: "desk-lead" } },
    );
    await run.two.resume({ pauseId: await run.waiting(), reply: "no" });

    expect(await run.spentToday()).toBeCloseTo(BOTH, 9);
  });
});
