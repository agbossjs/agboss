/**
 * #1843 — an execution held for a call whose action can ask the other system: the framework lets the step ask again by
 * itself, three times at most and spaced, and tells people of the hold once. Never where asking learns nothing or runs more
 * than the step's own code: a key that is only replayed, an agent's tool, an undo, a cancel or a stop under way.
 */
import { beforeEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { HELD_STOP_KEY, InterruptKind, requestValueOf } from "../../src/app/interrupt-requests.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { Reconciliation } from "../../src/index.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { callTool, testWith, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { did, sent } from "./fixtures/cancelled-call.workflow.js";
import {
  inRow,
  OwedUndoApplication,
  passes,
  resetOwed,
  SqliteOwedUndoApplication,
} from "./fixtures/owed-undo.workflow.js";
import { resetOrder } from "./fixtures/cancelled-call.workflow.js";
import {
  AgentStart,
  bank,
  paid,
  ParentStart,
  PayerAgent,
  ran,
  receipts,
  replaying,
  resetBank,
  side,
  silent,
  slow,
  SlowPayTool,
  UndoStart,
  UnknownCallApplication,
} from "./fixtures/unknown-call.workflow.js";

const test = testWith(UnknownCallApplication);
const owedTest = testWith(OwedUndoApplication, { storage: "listed" });
const sqliteOwedTest = testWith(SqliteOwedUndoApplication, { storage: "listed" });
const ORDER = { text: "order 42" };
const TENANT = { tenantId: "default" };
const THREAD = { threadId: "t-order" };

beforeEach(() => {
  resetBank();
  resetOrder();
  resetOwed();
  resetLogged();
});

/** Time passes, the workers looking all the while. */
async function pass(clock: VirtualClock, time: Milliseconds, step = SWEEP_EVERY): Promise<void> {
  for (let passed = 0; passed < time; passed += step) await clock.advance(step);
}

const heldOf = async (app: TestApp) => (await app.listHeld(TENANT)).items;
const statusOf = async (app: TestApp) =>
  (await app.getStatusHistory(THREAD.threadId)).at(-1)?.toStatus;
const told = () => logged.filter(({ code }) => code === "hold.escalation-due").length;

describe("#1843: a held execution asks the other system again by itself", () => {
  for (const [what, start] of [
    ["the step", side.start],
    ["a component that swallows the error", silent.start],
    ["a child workflow", ParentStart],
  ] as const)
    test(`${what}: an answer the bank has by then lets it go on, and nothing is sent again`, async ({
      app,
      clock,
    }) => {
      await execute(app, start, ORDER, THREAD);
      bank.verdict = () => Reconciliation.completed({ id: "found-1" });

      await pass(clock, minutes(2));

      expect(await statusOf(app)).toBe("finished");
      expect({ paid, ran, asked: bank.asked }).toEqual({
        paid: ["primary"],
        ran: ["next"],
        asked: 1,
      });
      expect(await heldOf(app)).toEqual([]);
    });

  test("not carried out: it is sent once more, as after a crash", async ({ app, clock }) => {
    await execute(app, side.start, ORDER, THREAD);
    bank.isLosing = false;
    bank.verdict = () => Reconciliation.notExecuted();

    await pass(clock, minutes(2));

    expect(await statusOf(app)).toBe("finished");
    expect(paid).toEqual(["primary", "primary"]);
    expect(receipts).toEqual([{ id: "primary-1" }]);
  });

  test("never an answer: asked three times, spaced, then a person's; the hold says how often and is told once", async ({
    app,
    clock,
  }) => {
    await execute(app, side.start, ORDER, THREAD);
    expect((await heldOf(app))[0]?.unknownEffects?.[0]).not.toHaveProperty("timesAsked");

    const asked: number[] = [];
    for (const time of [minutes(2), minutes(7), minutes(4), minutes(58), minutes(4)]) {
      await pass(clock, time);
      asked.push(bank.asked);
    }
    // a day in which only the second notice is due: in long steps, each a sweep, so the test stays within its limit
    await pass(clock, hours(24), minutes(15));
    asked.push(bank.asked);

    expect(asked).toEqual([1, 1, 2, 2, 3, 3]);
    expect(paid).toEqual(["primary"]);
    const [held] = await heldOf(app);
    expect(held?.holdEpoch).toBe(4);
    expect(held?.unknownEffects).toMatchObject([{ name: "primary", timesAsked: 3 }]);
    // the first notice and, hours later, the second one: neither once more for each ask
    expect(told()).toBe(2);
  });
});

describe("#1843: a held execution is not run again to ask", () => {
  /** A day later nothing was asked and the tree is held as it was. */
  async function expectLeft(app: TestApp, clock: VirtualClock): Promise<void> {
    await pass(clock, hours(3));
    expect(bank.asked).toBe(0);
    expect(await heldOf(app)).toMatchObject([{ holdEpoch: 1 }]);
  }

  const cases: readonly (readonly [string, Class, readonly string[]])[] = [
    [
      "a call whose key is only replayed: a second run learns nothing",
      replaying.start,
      ["primary"],
    ],
    ["an undo's call", UndoStart, ["primary"]],
  ];
  for (const [what, start, sent] of cases)
    test(what, async ({ app, clock }) => {
      await execute(app, start, ORDER, THREAD);
      await expectLeft(app, clock);
      expect(paid).toEqual(sent);
    });

  test("an agent's tool call: the model would be asked again", async ({
    app,
    clock,
    mockModel,
  }) => {
    const script = mockModel(PayerAgent);
    script.respondWith(() => callTool(SlowPayTool, { text: "42" }));
    const run = execute(app, AgentStart, ORDER, THREAD);
    for (let turn = 0; turn < 3; turn += 1) await clock.advance(seconds(3));
    await run;
    expect(slow.isDeaf).toBe(false);

    await expectLeft(app, clock);

    expect(script.requests).toHaveLength(1);
  });

  owedTest("a cancel remembered over the call", async ({ app, clock }) => {
    await execute(app, inRow.start, ORDER, THREAD);
    await app.cancel(THREAD.threadId);

    await pass(clock, hours(3));

    expect(passes).toHaveLength(1);
    expect(await heldOf(app)).toMatchObject([{ holdEpoch: 1, onLift: "ends" }]);
  });
});

describe("#1843: a cancel, stop or pause landing between beforeClear and clearFrameworkHold wins", () => {
  /** Hooks `records.findByTenantIdAndRunId` inside `finishLatchedLift` (after `beforeClear`, before `clearFrameworkHold`). */
  function injectInWindow(
    app: TestApp,
    inject: (
      leases: ExecutionLeaseRepository,
      trees: ExecutionTreeRepository,
      tree: { tenantId: string; rootExecutionId: string },
    ) => Promise<void>,
  ): { readonly didInject: () => boolean } {
    const records = app.resolve(ExecutionRecordRepository);
    const leases = app.resolve(ExecutionLeaseRepository);
    const trees = app.resolve(ExecutionTreeRepository);
    const origLatch = leases.latchHoldLift.bind(leases);
    const origPauseOf = leases.pauseOf.bind(leases);
    const origFind = records.findByTenantIdAndRunId.bind(records);
    const origClear = leases.clearFrameworkHold.bind(leases);
    let latched = false;
    let armed = false;
    let injected = false;
    leases.latchHoldLift = async (tree, epoch) => {
      latched = true;
      return origLatch(tree, epoch);
    };
    leases.pauseOf = async (tree) => {
      const found = await origPauseOf(tree);
      if (latched) armed = true;
      return found;
    };
    leases.clearFrameworkHold = (tree, transition, epoch) => {
      armed = false;
      return origClear(tree, transition, epoch);
    };
    records.findByTenantIdAndRunId = async (tenantId, runId) => {
      const found = await origFind(tenantId, runId);
      if (armed && !injected) {
        injected = true;
        await inject(leases, trees, { tenantId, rootExecutionId: runId });
      }
      return found;
    };
    return { didInject: () => injected };
  }

  sqliteOwedTest(
    "cancel landing between beforeClear and clearFrameworkHold: no action or model call runs, cancel undoes",
    async ({ app, clock }) => {
      await execute(app, inRow.start, ORDER, THREAD);
      const beforePasses = passes.length;
      const beforeSent = sent.length;
      const hook = injectInWindow(app, (leases, _trees, tree) =>
        leases.requestCancel(tree).then(() => undefined),
      );

      await pass(clock, minutes(2));

      expect(hook.didInject()).toBe(true);
      expect(passes).toHaveLength(beforePasses);
      expect(sent).toHaveLength(beforeSent);
      expect(did).toContain("unbooked");
      expect(await statusOf(app)).toBe("cancelled");
    },
  );

  sqliteOwedTest(
    "stop landing between beforeClear and clearFrameworkHold: no action or model call runs, stop ends without undo",
    async ({ app, clock }) => {
      await execute(app, inRow.start, ORDER, THREAD);
      const beforePasses = passes.length;
      const beforeSent = sent.length;
      const hook = injectInWindow(app, async (leases, trees, tree) => {
        await leases.requestStop(tree, InterruptMode.Immediate);
        await trees.saveIfAbsentInTree(
          tree,
          HELD_STOP_KEY,
          requestValueOf({
            kind: InterruptKind.Stop,
            mode: InterruptMode.Immediate,
            ownerId: "alice",
            requestedAt: clock.now().toISOString(),
          }),
        );
      });

      await pass(clock, minutes(2));

      expect(hook.didInject()).toBe(true);
      expect(passes).toHaveLength(beforePasses);
      expect(sent).toHaveLength(beforeSent);
      expect(did).not.toContain("unbooked");
      expect(await statusOf(app)).toBe("stopped");
    },
  );

  sqliteOwedTest(
    "pause landing between beforeClear and clearFrameworkHold: no action or model call runs, pause parks",
    async ({ app, clock }) => {
      await execute(app, inRow.start, ORDER, THREAD);
      const beforePasses = passes.length;
      const beforeSent = sent.length;
      const hook = injectInWindow(app, (leases, _trees, tree) =>
        leases.requestPause(tree, { mode: InterruptMode.Immediate }).then(() => undefined),
      );

      await pass(clock, minutes(2));

      expect(hook.didInject()).toBe(true);
      expect(passes).toHaveLength(beforePasses);
      expect(sent).toHaveLength(beforeSent);
      expect(await statusOf(app)).toBe("paused");
      expect(await heldOf(app)).toEqual([]);
      const leases = app.resolve(ExecutionLeaseRepository);
      const [record] = await app.getStatusHistory(THREAD.threadId);
      expect(record).toBeDefined();
      const found = await app
        .resolve(ExecutionRecordRepository)
        .findByTenantIdAndRunId(TENANT.tenantId, "execution-1");
      if (found !== undefined) {
        const marks = await leases.pauseOf({
          tenantId: TENANT.tenantId,
          rootExecutionId: "execution-1",
        });
        expect(marks.pause).toBeDefined();
        expect(marks.hold).toBeUndefined();
      }
    },
  );
});
