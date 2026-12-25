/**
 * Once an erasure with the default options has completed, a child that another instance works on starts nothing more: no
 * guarded effect, no call whose intent was recorded before, and no next action, whether its root ended with the request or before it. On both stores of the core.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { BaseCheckpointSaver } from "../../src/langchain-adapter/checkpoints.js";
import { EraseStatus } from "../../src/app/erase-types.js";
import { Text, WorkflowStartTextDto } from "../../src/dto/index.js";
import {
  Action,
  ChildPlacement,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { erasedOn } from "../helpers/erased.js";
import { execute, onStart } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";

/** What the child would do next once it goes on. */
const NEXT = ["guarded effect", "recorded call", "next action"] as const;
type Next = (typeof NEXT)[number];

/** The child at work: its first action waits until the test lets it go on, and what it did then. */
const child = {
  isAtWork: false,
  next: "next action" as Next,
  did: [] as string[],
  signal: undefined as AbortSignal | undefined,
  goOn: (): void => undefined,
};

/** The child is at work until the test lets it go on. */
const atWork = (): Promise<void> =>
  new Promise<void>((resolve) => {
    child.goOn = resolve;
    child.isAtWork = true;
  });

class DoneDto {
  @Text({ prompt: "x" })
  text!: string;
}

@Action({
  name: "far-first-action",
  description: "Waits, then makes an effect",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency, ExecutionContext],
})
class FarFirstAction {
  constructor(
    private readonly idempotency: Idempotency,
    private readonly executionContext: ExecutionContext,
  ) {}

  async execute(): Promise<void> {
    child.signal = this.executionContext.signal;
    if (child.next === "recorded call") {
      // it waits once its intent is recorded (`heldAtItsIntent`)
      await this.idempotency.sendOnce({
        ...{ name: "call", target: "bank", operation: "charge", request: { amount: 1 } },
        ...{
          timeout: seconds(5),
          ttl: hours(1),
          recovery: OutboundRecovery.replayWithin(hours(1)),
        },
        send: () => {
          child.did.push("recorded call");
          return Promise.resolve({ ok: true });
        },
      });
      return;
    }
    await atWork();
    if (child.next === "guarded effect")
      await this.idempotency.fenced("effect", () => {
        child.did.push("guarded effect");
        return { ok: true };
      });
  }
}

@Action({
  name: "far-second-action",
  description: "The child's next action",
  effect: "at-least-once",
  reason: "a test double",
  timeout: hours(1),
  input: { message: WorkflowStartTextDto },
  output: DoneDto,
})
class FarSecondAction {
  execute(): Promise<DoneDto> {
    child.did.push("next action");
    return Promise.resolve({ text: "done" });
  }
}

@WorkflowStart({ name: "far-workflow-start", description: "x", input: WorkflowStartTextDto })
class FarStart {}

@WorkflowFinish({ name: "far-workflow-finish", description: "x", output: DoneDto })
class FarFinish {}

@Workflow({
  name: "far-workflow",
  version: "1.0.0",
  placement: ChildPlacement.AnyWorker,
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(FarStart).toAction(FarFirstAction).toAction(FarSecondAction).toFinish(FarFinish)],
})
class FarWorkflow {}

@WorkflowStart({ name: "near-workflow-start", description: "x", input: WorkflowStartTextDto })
class NearStart {}

@WorkflowFinish({ name: "near-workflow-finish", description: "x", output: DoneDto })
class NearFinish {}

@Workflow({
  name: "near-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(NearStart).toWorkflow(FarWorkflow).toFinish(NearFinish)],
})
class NearWorkflow {}

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "child-elsewhere-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "child-elsewhere-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(() => {
  Object.assign(child, { isAtWork: false, did: [] });
});

const ANN = { threadId: "t-1", ownerId: "ann" };

/** The child does not learn of its root's end while `isUnheard.is`: neither from its row nor from the cancel's key. */
function unheardOn(app: TestApp): { is: boolean } {
  const isUnheard = { is: true };
  const away = new Error("not heard");
  const queue = app.resolve(ChildExecutionQueueRepository);
  const row = queue.findByTenantIdAndExecutionId.bind(queue);
  vi.spyOn(queue, "findByTenantIdAndExecutionId").mockImplementation((...key) =>
    isUnheard.is ? Promise.reject(away) : row(...key),
  );
  const trees = app.resolve(ExecutionTreeRepository);
  const key = trees.findByIdInTree.bind(trees);
  vi.spyOn(trees, "findByIdInTree").mockImplementation((...asked) =>
    isUnheard.is ? Promise.reject(away) : key(...asked),
  );
  return isUnheard;
}

/** A call of the child waits between the record of its intent and its send. */
function heldAtItsIntent(app: TestApp): void {
  const calls = app.resolve(OutboundCallRepository);
  const save = calls.saveIfAbsent.bind(calls);
  vi.spyOn(calls, "saveIfAbsent").mockImplementation(async (...call) => {
    const saved = await save(...call);
    await atWork();
    return saved;
  });
}

const pass = async (clock: VirtualClock, turns: number): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) {
    await settle();
    await clock.advance(seconds(10));
  }
};

/** The root on the first instance, its child at work on the second. */
async function childElsewhere(apps: readonly TestApp[], clock: VirtualClock, next: Next) {
  const [near, far] = apps;
  if (near === undefined || far === undefined) throw new Error("the test runs two instances");
  child.next = next;
  await far.ready();
  heldAtItsIntent(far);
  await near.ready();
  const run = execute(near, NearStart, { text: "x" }, ANN).catch((error: unknown) => error);
  // a worker that missed the wake looks again by the clock
  await until(async () => {
    await settle();
    if (!child.isAtWork) await clock.advance("200ms");
    return child.isAtWork;
  }, "the child at work");
  return { near, far, run };
}

/** The root ended and its child is still at work: it has not looked at its tree since. */
async function childOfEndedRoot(apps: readonly TestApp[], clock: VirtualClock, next: Next) {
  const { near, far, run } = await childElsewhere(apps, clock, next);
  const isUnheard = unheardOn(far);
  // the end of the root forgets its keys, and its child's row stays
  for (const app of [near, far])
    vi.spyOn(
      app.resolve(ChildExecutionQueueRepository),
      "deleteAllByTenantIdAndRootExecutionId",
    ).mockRejectedValue(new Error("the row stays"));
  const root = { isOver: false };
  void run.then(() => {
    root.isOver = true;
  });
  expect(await near.cancel(ANN.threadId, { ownerId: ANN.ownerId })).toEqual({
    cancelled: true,
    isUndoPending: true,
  });
  // #1872 Option A: even without undoable actions, the cancel waits up to one lease (30 s) for a remote child
  for (let second = 0; second < 5 && !root.isOver; second += 1) {
    await settle();
    await clock.advance(seconds(1));
  }
  expect(root.isOver, "still waiting for the remote child before the one-lease bound").toBe(false);
  for (let second = 5; second < 32 && !root.isOver; second += 1) {
    await settle();
    await clock.advance(seconds(1));
  }
  isUnheard.is = false;
  // LookTrust (#1892) aborts the unheard child at 29 s, before Option A's 30 s bound finishes the root
  expect(root.isOver, "the root is over after the one-lease bound").toBe(true);
  expect(child.did, "the child has done nothing yet").toEqual([]);
  return { near, far };
}

type StoreCall = (...asked: never[]) => Promise<unknown>;

/** The store carries out the next call of `method`, and its answer comes once the test lets it. */
function answeredLate<TMethod extends string>(
  store: Readonly<Record<TMethod, StoreCall>>,
  method: TMethod,
): { isDone: boolean; answer: () => void } {
  const late = { isDone: false, answer: (): void => undefined };
  const answered = new Promise<void>((resolve) => {
    late.answer = resolve;
  });
  const real: StoreCall = store[method].bind(store);
  const held: StoreCall = async (...asked) => {
    // the next call only: the store's own method is back for the others
    Reflect.deleteProperty(store, method);
    const answer = await real(...asked);
    late.isDone = true;
    await answered;
    return answer;
  };
  Reflect.set(store, method, held);
  return late;
}

/** An application of its own for each case: ids start again with each, and on one database they are erased already. */
const caseOn = (store: "memory" | "sqlite") =>
  testWith(sealedJobSearchApplication(store, [NearWorkflow]), { storage: "listed", instances: 2 });

describe.each(["memory", "sqlite"] as const)("a child on another instance (%s)", (store) => {
  for (const next of NEXT) {
    caseOn(store)(
      `its root ended before the request: no ${next} after it`,
      async ({ apps, clock }) => {
        const { near } = await childOfEndedRoot(apps, clock, next);

        const report = await erasedOn(near, { ownerId: ANN.ownerId });
        child.goOn();
        await pass(clock, 12);

        expect(report.status).toBe(EraseStatus.Completed);
        expect(child.did).toEqual([]);
      },
    );

    caseOn(store)(
      `its root ends with the request: no ${next} after it`,
      async ({ apps, clock }) => {
        const { near, far, run } = await childElsewhere(apps, clock, next);
        const isUnheard = unheardOn(far);

        // #1872 Option A: while the remote child cannot hear the cancel, the root waits one lease (30 s = default drain);
        // the first erase answers BlockedByUndo as documented, and the retry completes once the root ends at the bound.
        const first = await erasedOn(near, { ownerId: ANN.ownerId });
        expect(first.status).toBe(EraseStatus.BlockedByUndo);
        expect(first.unfinishedUndo).toHaveLength(1);
        const report = await erasedOn(near, { ownerId: ANN.ownerId });
        isUnheard.is = false;
        child.goOn();
        await pass(clock, 12);
        await run;

        expect(report.status).toBe(EraseStatus.Completed);
        expect(child.did).toEqual([]);
      },
    );

    caseOn(store)(
      `an answer its store gave before the request: no ${next} on it afterwards`,
      async ({ apps, clock }) => {
        const { near, far, run } = await childElsewhere(apps, clock, next);
        const leases = far.resolve(ExecutionLeaseRepository);
        const answers =
          next === "next action"
            ? [answeredLate(far.resolve(BaseCheckpointSaver), "put")]
            : [answeredLate(leases, "renew"), answeredLate(leases, "treeGoneOf")];
        const root = { isOver: false };
        void run.then(() => {
          root.isOver = true;
        });
        expect(await near.cancel(ANN.threadId, { ownerId: ANN.ownerId })).toEqual({
          cancelled: true,
          isUndoPending: true,
        });
        child.goOn();
        await until(() => answers.every(({ isDone }) => isDone), "the store's part done");
        expect(child.did, "it waits for the answer").toEqual([]);
        // wait past the one-lease Option A bound so the root is over while the store's answer is still held
        for (let second = 0; second < 32 && !root.isOver; second += 1) {
          await settle();
          await clock.advance(seconds(1));
        }
        expect(root.isOver, "the root ended at the one-lease bound").toBe(true);

        const report = await erasedOn(near, { ownerId: ANN.ownerId });
        for (const { answer } of answers) answer();
        await pass(clock, 12);

        expect(report.status).toBe(EraseStatus.Completed);
        expect(child.did).toEqual([]);
      },
    );
  }
});
