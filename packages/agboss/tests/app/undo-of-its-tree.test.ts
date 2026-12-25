/** An automatic undo of what a child did belongs to the child's tree: its root, its events, its effect keys, every wait for the tree's steps. */
import { beforeEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { Text } from "../../src/dto/index.js";
import {
  Action,
  Application,
  ExecutionContext,
  Observer,
  StepError,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type CompensationStartEvent,
  type ExecutionEndEvent,
  type ExecutionStartEvent,
} from "../../src/index.js";
import { effectKeyOf } from "../../src/stores/index.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { days, hours, minutes, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction, toFinish, toWorkflow } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

class NoteDto {
  @Text({ prompt: "a note" }) note!: string;
}

interface Refund {
  readonly key: string;
  readonly executionId: string;
  readonly rootExecutionId: string;
  readonly effectRoot: string;
  readonly instanceId: string;
}

/** Each run of the refund and each event of it; where the first refund waits; the execution that paid. */
const seen = {
  refunds: [] as Refund[],
  events: [] as CompensationStartEvent[],
  ended: [] as string[],
  root: "",
  paidBy: "",
  paidParent: "" as string | undefined,
  inRefund: (): Promise<void> => Promise.resolve(),
};

const input = { note: NoteDto };
const timeout = hours(1);
const told = { effect: "at-least-once", reason: "a test double", timeout, input } as const;

@Action({
  ...{ timeout, input, effect: "idempotent", deps: [ExecutionContext] },
  name: "refund-action",
  description: "gives the payment back",
})
class RefundAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  async execute(): Promise<void> {
    const { executionId, root, step, tenant } = this.executionContext;
    seen.refunds.push({
      key: step.idempotencyKey,
      executionId,
      rootExecutionId: root.executionId,
      effectRoot: effectKeyOf(this.executionContext, "refund").rootExecutionId ?? "",
      instanceId: tenant.application.instanceId,
    });
    if (seen.refunds.length === 1) await seen.inRefund();
  }
}

@Action({
  ...told,
  name: "pay-action",
  description: "pays",
  compensateWith: RefundAction,
  deps: [ExecutionContext],
})
class PayAction {
  constructor(private readonly executionContext: ExecutionContext) {}

  execute(): void {
    seen.paidBy = this.executionContext.executionId;
    seen.paidParent = this.executionContext.parent?.executionId;
  }
}

@Action({ ...told, name: "failing-action", description: "fails once the payment is made" })
class FailingAction {
  async execute(): Promise<void> {
    await until(() => seen.paidBy !== "", "the payment");
    throw new Error("the step failed");
  }
}

@Observer({ name: "undo-observer" })
class UndoObserver {
  onExecutionStart(event: ExecutionStartEvent): void {
    if (event.parentExecutionId === undefined) seen.root = event.executionId;
  }

  onExecutionEnd(event: ExecutionEndEvent): void {
    if (event.parentExecutionId === undefined) seen.ended.push(event.executionId);
  }

  onCompensationStart(event: CompensationStartEvent): void {
    seen.events.push(event);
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

/** The payment two levels down. */
@Workflow({
  ...common,
  name: "middle-workflow",
  flow: [onStart(startOf("middle")).toWorkflow(PayingWorkflow).toFinish(finishOf("middle"))],
})
class MiddleWorkflow {}

/** The three ways it is undone — a failed step, a failed join, the end of the tree — after `child` paid. */
function shapesOver(prefix: string, child: Class) {
  const [StepStart, JoinStart, TreeStart] = ["step", "join", "tree"].map((shape) =>
    startOf(`${prefix}-${shape}`),
  ) as [Class, Class, Class];
  @Workflow({
    ...common,
    name: `${prefix}-step-workflow`,
    flow: [
      onStart(StepStart)
        .toWorkflow(child)
        .toAction(FailingAction)
        .onError(StepError, toFinish(finishOf(`${prefix}-step-failed`)))
        .toFinish(finishOf(`${prefix}-step`)),
    ],
  })
  class StepWorkflow {}
  @Workflow({
    ...common,
    name: `${prefix}-join-workflow`,
    flow: [
      onStart(JoinStart)
        .inParallel([toWorkflow(child), toAction(FailingAction)])
        .join()
        .onError(StepError, toFinish(finishOf(`${prefix}-join-failed`)))
        .toFinish(finishOf(`${prefix}-join`)),
    ],
  })
  class JoinWorkflow {}
  @Workflow({
    ...common,
    name: `${prefix}-tree-workflow`,
    flow: [
      onStart(TreeStart)
        .toWorkflow(child)
        .toAction(FailingAction)
        .toFinish(finishOf(`${prefix}-tree`)),
    ],
  })
  class TreeWorkflow {}
  return {
    workflows: [StepWorkflow, JoinWorkflow, TreeWorkflow],
    starts: [
      ["a failed step", StepStart],
      ["a failed join", JoinStart],
      ["the tree's end", TreeStart],
    ] as const,
  };
}
const near = shapesOver("near", PayingWorkflow);
const deep = shapesOver("deep", MiddleWorkflow);
const [, StepStart] = near.starts[0];

const application = {
  version: "1.0.0",
  budgets: TEST_BUDGETS,
  observers: [UndoObserver],
  workflows: [PayingWorkflow, MiddleWorkflow, ...near.workflows, ...deep.workflows],
  executionLimits: { compensationTimeout: hours(1), shutdownTimeout: minutes(5) },
} as const;

@Application({ ...application, name: "undo-tree-application" })
class UndoTreeApplication {}

@Application({
  ...application,
  name: "undo-tree-sqlite-application",
  storage: sqliteTestStorage({}),
})
class SqliteUndoTreeApplication {}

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

const started = (app: TestApp, start: Class): Promise<string> =>
  execute(app, start, { note: "n" }, { threadId: "t" }).then(
    (output) => output.status,
    (error: unknown) => `threw ${String(error)}`,
  );

sqliteFilePerTest();
beforeEach(() => {
  Object.assign(seen, { root: "", paidBy: "", paidParent: undefined });
  seen.refunds.length = seen.events.length = seen.ended.length = 0;
  seen.inRefund = () => Promise.resolve();
});

describe.each([
  ["in memory", UndoTreeApplication],
  ["SQLite", SqliteUndoTreeApplication],
] as const)("the undo of a child's payment (%s)", (_store, listed) => {
  const test = testWith(listed, { storage: "listed" });
  const pair = testWith(listed, { instances: 2, storage: "listed" });

  for (const [level, { starts }] of [
    ["one level down", near],
    ["two levels down", deep],
  ] as const)
    for (const [shape, start] of starts)
      test(`${level}, by ${shape}: the child's own execution, under the tree's root`, async ({
        app,
      }) => {
        await started(app, start);

        const rootExecutionId = seen.root;
        expect(rootExecutionId).not.toBe("");
        const place = { executionId: seen.paidBy, rootExecutionId };
        expect(seen.refunds).toMatchObject([{ ...place, effectRoot: rootExecutionId }]);
        expect(seen.events).toMatchObject([place]);
        // the direct parent where the entry says it; never a wrong one
        const parent = seen.events[0]?.parentExecutionId;
        expect([seen.paidParent, undefined]).toContain(parent);
        if (level === "one level down") expect(parent).toBe(rootExecutionId);
      });

  /** One instance stops while its refund runs; the other looks for work all the while. */
  async function stoppedInRefund(apps: readonly TestApp[]) {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("two instances");
    await Promise.all(apps.map((app) => app.ready()));
    const refund = gateOf();
    seen.inRefund = refund.wait;
    const call = started(first, StepStart);
    await refund.reached;
    return { first, second, refund, call };
  }

  pair(
    "a stop of the instance, and a cancel, while the refund runs: nobody else takes the tree before it is over",
    async ({ apps, clock }) => {
      const { first, second, refund, call } = await stoppedInRefund(apps);
      const closing = first.close();
      const cancelling = second.cancel("t").catch(String);
      for (let look = 0; look < 8; look += 1) await clock.advance(seconds(15));
      expect(seen.refunds).toHaveLength(1);

      refund.open();
      await Promise.all([call, closing]);
      for (let look = 0; look < 8; look += 1) await clock.advance(seconds(15));
      await cancelling;
      expect(seen.refunds).toHaveLength(1);
    },
  );

  pair(
    "the stop's time runs out in the refund: the next holder ends the undo under the same key",
    async ({ apps, clock }) => {
      const { first, refund, call } = await stoppedInRefund(apps);
      const closing = first.close();
      for (let look = 0; look < 30 && seen.refunds.length < 2; look += 1)
        await clock.advance(seconds(15));
      await until(() => seen.refunds.length === 2, "the next holder's refund");
      refund.open();
      await Promise.all([call, closing]);
      for (let look = 0; look < 8; look += 1) await clock.advance(seconds(15));

      expect(new Set(seen.refunds.map(({ key }) => key)).size).toBe(1);
      expect(new Set(seen.refunds.map(({ instanceId }) => instanceId)).size).toBe(2);
      expect(seen.refunds).toHaveLength(2);
      expect(seen.ended).toEqual([seen.root]);
    },
  );
});
