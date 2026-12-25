/**
 * A cancel that comes while a failed step's undo gives a payment back: it is given back once, in whichever order the
 * two undos run; a refund that failed is what the execution ends with, and what the refund cost is counted once.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { Text } from "../../src/dto/index.js";
import {
  Action,
  Application,
  CompensationStatus,
  CostLedgerRepository,
  ExecutionContext,
  ExecutionError,
  ExecutionStatus,
  ExecutionTreeRepository,
  Observer,
  SpendRecorder,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ExecutionErrorEvent,
} from "../../src/index.js";
import { loadsInFlight } from "../../src/infrastructure/clock.js";
import {
  TestConcurrency,
  testWith,
  type TestApp,
  type TestLeases,
} from "../../src/testing/index.js";
import { days, seconds, usd } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction, toFinish } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

class NoteDto {
  @Text({ prompt: "a note" }) note!: string;
}

/** The runs of the refund, by the undo's key, where the first one waits, and whether the bank refuses it. */
const seen = {
  refunds: [] as string[],
  inRefund: (): Promise<void> => Promise.resolve(),
  isRefused: false,
  /** What each execution without a parent failed with, on any instance. */
  failed: [] as ExecutionErrorEvent[],
};

@Observer({ name: "end-observer" })
class EndObserver {
  onExecutionError(event: ExecutionErrorEvent): void {
    if (event.parentExecutionId === undefined) seen.failed.push(event);
  }
}

const input = { note: NoteDto };
const timeout = seconds(600);
const told = { effect: "at-least-once", reason: "a test double", timeout, input } as const;

@Action({
  ...{ timeout, input, effect: "idempotent", deps: [ExecutionContext, SpendRecorder] },
  name: "refund-action",
  description: "gives the payment back",
})
class RefundAction {
  constructor(
    private readonly executionContext: ExecutionContext,
    private readonly spendRecorder: SpendRecorder,
  ) {}

  async execute(): Promise<void> {
    seen.refunds.push(this.executionContext.step.idempotencyKey);
    this.spendRecorder.record({ service: "bank-api", cost: usd(0.01) });
    if (seen.refunds.length === 1) await seen.inRefund();
    if (seen.isRefused) throw new Error("the bank refused");
  }
}

@Action({ ...told, name: "pay-action", description: "pays", compensateWith: RefundAction })
class PayAction {
  execute(): void {
    return undefined;
  }
}

@Action({ ...told, name: "failing-action", description: "fails" })
class FailingAction {
  execute(): void {
    throw new Error("the step failed");
  }
}

const startOf = (name: string): Class => {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "starts", input: NoteDto })
  class Start {}
  return Start;
};
const finishOf = (name: string): Class => {
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "ends", output: NoteDto })
  class Finish {}
  return Finish;
};
const common = { version: "1.0.0", runTtl: days(7), historyTtl: Ttl.Forever } as const;

@Workflow({
  ...common,
  name: "paying-workflow",
  flow: [onStart(startOf("paying")).toAction(PayAction).toFinish(finishOf("paying"))],
})
class PayingWorkflow {}

const ShopStart = startOf("shop");
@Workflow({
  ...common,
  name: "shop-workflow",
  flow: [
    onStart(ShopStart)
      .toWorkflow(PayingWorkflow)
      .toAction(FailingAction)
      .onError(StepError, toFinish(finishOf("shop-failed")))
      .toFinish(finishOf("shop")),
  ],
})
class ShopWorkflow {}

const JoinStart = startOf("join");
@Workflow({
  ...common,
  name: "join-workflow",
  flow: [
    onStart(JoinStart)
      .inParallel([toAction(PayAction), toAction(FailingAction)])
      .join()
      .onError(StepError, toFinish(finishOf("join-failed")))
      .toFinish(finishOf("join")),
  ],
})
class JoinWorkflow {}

const application = {
  version: "1.0.0",
  budgets: TEST_BUDGETS,
  observers: [EndObserver],
  workflows: [PayingWorkflow, ShopWorkflow, JoinWorkflow],
} as const;

@Application({ ...application, name: "partial-undo-application" })
class PartialUndoApplication {}

@Application({
  ...application,
  name: "partial-undo-sqlite-application",
  storage: sqliteTestStorage({}),
})
class SqlitePartialUndoApplication {}

/** Below the bound of a store call: what holds a hung join back is not that its read is given up. */
const executionLimits = { compensationTimeout: seconds(1) } as const;

@Application({ ...application, executionLimits, name: "short-undo-application" })
class ShortUndoApplication {}

@Application({
  ...application,
  executionLimits,
  name: "short-undo-sqlite-application",
  storage: sqliteTestStorage({}),
})
class SqliteShortUndoApplication {}

/** A gate: `reached` once somebody waits at it, `open` lets everybody through. */
function gateOf() {
  let open = (): void => undefined;
  let arrive = (): void => undefined;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const wait = (): Promise<void> => {
    arrive();
    return opened;
  };
  return { open, reached, wait };
}

/** Lets everything that can go on without a gate go on; a module loaded on first use takes more turns than are counted. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) {
    await Promise.all(loadsInFlight());
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const isUndoneKey = (name: string): boolean => name.startsWith("@agboss/compensated/");

const started = (app: TestApp, start: Class = ShopStart): Promise<string> =>
  execute(app, start, { note: "n" }, { threadId: "t" }).then(
    (output) => output.status,
    (error: unknown) => `threw ${String(error)}`,
  );

sqliteFilePerTest();
beforeEach(() => {
  seen.refunds.length = 0;
  seen.inRefund = () => Promise.resolve();
  seen.isRefused = false;
  seen.failed.length = 0;
});

describe.each([
  ["in memory", PartialUndoApplication],
  ["SQLite", SqlitePartialUndoApplication],
] as const)("a cancel during a failed step's undo (%s)", (_store, listed) => {
  const test = testWith(listed, { concurrency: TestConcurrency.Real, storage: "listed" });

  test("the cancel's undo comes while the step's own is in its refund: one refund", async ({
    app,
  }) => {
    await app.ready();
    const refund = gateOf();
    seen.inRefund = refund.wait;
    const undoing = gateOf();
    const trees = app.resolve(ExecutionTreeRepository);
    const save = trees.saveIfAbsentInTree.bind(trees);
    vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (tree, name, value) => {
      const isSaved = await save(tree, name, value);
      if (name === "@agboss/unwinding") void undoing.wait();
      return isSaved;
    });

    const call = started(app);
    await refund.reached;
    const cancelling = app.cancel("t");
    // #1852: cancel waits for the running RefundAction before writing @agboss/unwinding
    refund.open();
    await undoing.reached;
    await settled();

    expect(await call).toBe(ExecutionStatus.Cancelled);
    await cancelling;
    expect(seen.refunds).toHaveLength(1);
  });

  test("the step's own undo starts only once the cancelled tree has ended: one refund", async ({
    app,
  }) => {
    await app.ready();
    const reading = gateOf();
    const trees = app.resolve(ExecutionTreeRepository);
    const find = trees.findByIdInTree.bind(trees);
    let reads = 0;
    vi.spyOn(trees, "findByIdInTree").mockImplementation(async (tree, name) => {
      const value = await find(tree, name);
      if (isUndoneKey(name) && (reads += 1) === 1) await reading.wait();
      return value;
    });

    const call = started(app);
    await reading.reached;
    const cancelling = app.cancel("t");
    // #1852: cancel waits for the running step's undo read before ending the cancelled tree
    reading.open();
    expect(await call).toBe(ExecutionStatus.Cancelled);
    await cancelling;
    await until(() => seen.refunds.length > 0, "the cancel's refund");
    await settled();

    expect(seen.refunds).toHaveLength(1);
  });
});

describe.each([
  // past the timeout, the read of the marks still within its bound: only the join's own visit keeps it from undoing
  ["a timeout of 1 s, in memory", ShortUndoApplication, seconds(5)],
  ["a timeout of 1 s, SQLite", SqliteShortUndoApplication, seconds(5)],
  // the default of 15 s: the read is given up at the same time
  ["the default timeout, in memory", PartialUndoApplication, seconds(20)],
  ["the default timeout, SQLite", SqlitePartialUndoApplication, seconds(20)],
] as const)(
  "a failed join that hangs past the end of its cancelled tree (%s)",
  (_name, listed, past) => {
    testWith(listed, { concurrency: TestConcurrency.Real, storage: "listed" })(
      "undoes nothing again: one refund",
      async ({ app, clock }) => {
        await app.ready();
        const reading = gateOf();
        const trees = app.resolve(ExecutionTreeRepository);
        const find = trees.findByIdInTree.bind(trees);
        let reads = 0;
        vi.spyOn(trees, "findByIdInTree").mockImplementation(async (tree, name) => {
          const value = await find(tree, name);
          if (isUndoneKey(name) && (reads += 1) === 1) await reading.wait();
          return value;
        });

        const call = started(app, JoinStart);
        await reading.reached;
        const cancelling = app.cancel("t");
        // #1852: cancel waits for the hanging join read before ending the cancelled tree
        await clock.advance(past);
        reading.open();
        expect(await call).toBe(ExecutionStatus.Cancelled);
        await cancelling;
        await until(() => seen.refunds.length > 0, "the cancel's refund");
        await settled();

        expect(seen.refunds).toHaveLength(1);
      },
    );
  },
);

/** What the ledger is asked to save for the refund's service, by entry; the refund's own cost and no other. */
function bankCharges(app: TestApp): string[] {
  const ledger = app.resolve(CostLedgerRepository);
  const save = ledger.saveAll.bind(ledger);
  const charges: string[] = [];
  vi.spyOn(ledger, "saveAll").mockImplementation(async (counters, entries) => {
    await save(counters, entries);
    for (const entry of entries)
      if (JSON.stringify(entry).includes("bank-api")) charges.push(entry.ledgerId);
  });
  return charges;
}

describe.each([
  ["a failed step, in memory", PartialUndoApplication, ShopStart],
  ["a failed step, SQLite", SqlitePartialUndoApplication, ShopStart],
  ["a failed join, in memory", PartialUndoApplication, JoinStart],
  ["a failed join, SQLite", SqlitePartialUndoApplication, JoinStart],
] as const)("the outcome of the refund that a cancel meets (%s)", (_name, listed, start) => {
  const test = testWith(listed, { concurrency: TestConcurrency.Real, storage: "listed" });

  /** The execution's end, cancelled while the refund of its failed step runs. */
  async function cancelledInRefund(app: TestApp): Promise<unknown> {
    const refund = gateOf();
    seen.inRefund = refund.wait;
    const undoing = gateOf();
    const trees = app.resolve(ExecutionTreeRepository);
    const save = trees.saveIfAbsentInTree.bind(trees);
    vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (tree, name, value) => {
      const isSaved = await save(tree, name, value);
      if (name === "@agboss/unwinding") void undoing.wait();
      return isSaved;
    });
    const call = execute(app, start, { note: "n" }, { threadId: "t" }).catch(
      (error: unknown) => error,
    );
    await refund.reached;
    const cancelling = app.cancel("t").catch(() => undefined);
    // #1852: cancel waits for the running RefundAction before writing @agboss/unwinding
    refund.open();
    await undoing.reached;
    await settled();
    const ended = await call;
    await cancelling;
    await settled();
    return ended;
  }

  test("the bank refuses it: the execution ends with the failed undo, told once", async ({
    app,
  }) => {
    await app.ready();
    seen.isRefused = true;

    const ended = await cancelledInRefund(app);

    expect(ended).toBeInstanceOf(ExecutionError.CompensationFailed);
    const { failures } = ended as ExecutionError.CompensationFailed;
    expect(failures.map(({ compensated, status }) => [compensated.nodeId, status])).toEqual([
      [expect.stringContaining("pay-action"), CompensationStatus.Failed],
    ]);
    expect(seen.refunds).toHaveLength(1);
  });

  test("its cost is in the ledger once, and the cancelled output lists it", async ({ app }) => {
    await app.ready();
    const charges = bankCharges(app);

    const ended = await cancelledInRefund(app);

    expect(charges).toHaveLength(1);
    expect(ended).toMatchObject({
      status: ExecutionStatus.Cancelled,
      compensations: [{ status: CompensationStatus.Compensated }],
    });
  });

  test("no cancel comes: the visit's update does not count the cost a second time", async ({
    app,
  }) => {
    await app.ready();
    const charges = bankCharges(app);

    const ended = await execute(app, start, { note: "n" }, { threadId: "t" });
    await settled();

    expect(ended.status).toBe(ExecutionStatus.Finished);
    expect(charges).toHaveLength(1);
    expect(ended.spend.calls).toBe(1);
  });

  test("no cancel comes and the bank refuses: one failure, not wrapped again", async ({ app }) => {
    await app.ready();
    seen.isRefused = true;
    const charges = bankCharges(app);

    const ended: unknown = await execute(app, start, { note: "n" }, { threadId: "t" }).catch(
      (error: unknown) => error,
    );

    expect(ended).toBeInstanceOf(ExecutionError.CompensationFailed);
    const failed = ended as ExecutionError.CompensationFailed;
    expect(failed.failures).toHaveLength(1);
    expect(failed.cause).not.toBeInstanceOf(ExecutionError.CompensationFailed);
    expect(charges).toHaveLength(1);
  });
});

/** Where the first holder stops for good: the refund failed, and nobody but its process knows; or the tree's end is marked. */
enum LostAt {
  RefundFailed = "right after the refund failed",
  EndMarked = "once the end is marked",
}

/** Freezes `app` for good at `lostAt`: `lost` once it is, `undoing` once the tree's end is marked. */
function losing(
  app: TestApp,
  leases: TestLeases,
  { lostAt, isPaidLater }: { readonly lostAt: LostAt; readonly isPaidLater: boolean },
) {
  const [lost, undoing] = [gateOf(), gateOf()];
  let isLost = false;
  const freeze = async (): Promise<void> => {
    // in memory the instances share their stores: the next holder's writes come through here too
    if (isLost) return;
    isLost = true;
    leases.freeze(app);
    seen.isRefused = !isPaidLater;
    await lost.wait();
  };
  const trees = app.resolve(ExecutionTreeRepository);
  const save = trees.saveIfAbsentInTree.bind(trees);
  vi.spyOn(trees, "saveIfAbsentInTree").mockImplementation(async (tree, name, value) => {
    const isSaved = await save(tree, name, value);
    if (name !== "@agboss/unwinding") return isSaved;
    void undoing.wait();
    if (lostAt === LostAt.EndMarked) await freeze();
    return isSaved;
  });
  // the refund's cost is saved once the refund ended, before anybody hears how
  const ledger = app.resolve(CostLedgerRepository);
  const charge = ledger.saveAll.bind(ledger);
  vi.spyOn(ledger, "saveAll").mockImplementation(async (counters, entries) => {
    await charge(counters, entries);
    if (lostAt === LostAt.RefundFailed && seen.refunds.length > 0) await freeze();
  });
  return { lost, undoing };
}

/** Checks the single reported end after takeover: the refund ran twice under one key, its outcome as the bank answered. */
function expectTakeoverOutcome(isPaidLater: boolean): void {
  expect(seen.failed).toHaveLength(1);
  expect(seen.refunds).toHaveLength(2);
  expect(new Set(seen.refunds).size).toBe(1);
  const [{ error, compensations } = {}] = seen.failed;
  expect(error).toMatchObject({ code: "execution.compensation-failed" });
  if (isPaidLater) {
    expect(compensations?.map(({ status }) => status)).toEqual([CompensationStatus.Compensated]);
    return;
  }
  expect(error).toMatchObject({
    failures: [{ compensated: { component: { name: "pay-action" } } }],
  });
  expect(compensations?.map(({ status }) => status)).toEqual([CompensationStatus.Failed]);
}

describe.each([
  ["a failed step, in memory", PartialUndoApplication, ShopStart],
  ["a failed step, SQLite", SqlitePartialUndoApplication, ShopStart],
  ["a failed join, in memory", PartialUndoApplication, JoinStart],
  ["a failed join, SQLite", SqlitePartialUndoApplication, JoinStart],
] as const)(
  "the refund failed, and another instance takes the tree over (%s)",
  (_name, listed, start) => {
    const test = testWith(listed, {
      instances: 2,
      concurrency: TestConcurrency.Real,
      storage: "listed",
    });

    for (const [what, isCancelled, lostAt, isPaidLater] of [
      ["cancelled", true, LostAt.RefundFailed, false],
      ["not cancelled", false, LostAt.RefundFailed, false],
      ["not cancelled", false, LostAt.EndMarked, false],
      ["not cancelled, the bank pays the second time", false, LostAt.EndMarked, true],
    ] as const)
      test(`${what}, the holder lost ${lostAt}: the next one tells it, once`, async ({
        apps,
        clock,
        leases,
      }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await Promise.all(apps.map((app) => app.ready()));
        seen.isRefused = true;
        const refund = gateOf();
        if (isCancelled) seen.inRefund = refund.wait;
        const { lost } = losing(first, leases, { lostAt, isPaidLater });

        const call = started(first, start);
        if (isCancelled) {
          await refund.reached;
          void first.cancel("t").catch(() => undefined);
          // #1852: cancel waits for the running RefundAction before writing @agboss/unwinding;
          // under LostAt.RefundFailed, ledger.saveAll freezes first before the pass ends.
          refund.open();
        }
        await lost.reached;
        expect(seen.failed).toEqual([]);
        for (let look = 0; look < 12 && seen.failed.length === 0; look += 1) {
          await clock.advance(seconds(15));
          await settled();
        }
        await until(() => seen.failed.length > 0, "the end where the tree was taken over");
        lost.open();
        leases.thaw(first);
        await call;
        await settled();

        expectTakeoverOutcome(isPaidLater);
      });
  },
);
