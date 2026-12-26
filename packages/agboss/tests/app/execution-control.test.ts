/**
 * #807 (A2A P1, design §4.1.3, §4.1.5, §4.3.2): the core seams an A2A task stands on — a reserved
 * execution id (one execution per task, ever), a cancel of one execution tree by its root id
 * (never its thread's other runs; honoured before the run's record exists), a sweep's fence of a
 * reserved id, and where a tree is as its durable records say.
 */
import { PauseError } from "../../src/core/error-families/pause-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CANCEL_REQUEST_KEY } from "../../src/app/cancel-requests.js";
import {
  answeredWithin,
  DurableExecutionStatus,
  ExecutionCancelOutcome,
  executionControlOf,
  type ExecutionControl,
} from "../../src/app/execution-control.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { withReservedExecutionId } from "../../src/app/tree-control.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { ExecutionStatus, type ExecutionOutput } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  Charge,
  Clerk,
  Hold,
  levers,
  OrderWorkflowStart,
  ReceiptDto,
  RecoveryApplication,
  resetRecovery,
  seen,
  StampedExecutionRecordRepository,
  Step,
} from "../infrastructure/fixtures/recovery.workflow.js";
import { MemorySaver } from "../../src/langchain-adapter/index.js";

const test = testWith(RecoveryApplication, { storage: "listed", instances: 2 });
const THREAD = "t-1";
const TASK = "task-1";
const tree = (rootExecutionId = TASK) => ({
  tenantId: "default",
  rootExecutionId,
  threadId: THREAD,
});

beforeEach(resetRecovery);
afterEach(() => {
  vi.restoreAllMocks();
});

/** The two instances of a test, built. */
async function pair(apps: readonly TestApp[]): Promise<readonly [TestApp, TestApp]> {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  await first.ready();
  await second.ready();
  return [first, second];
}

/** The instance's execution control (built by `createApp`). */
function controlOf(app: TestApp): ExecutionControl {
  const control = executionControlOf(app);
  if (control === undefined) throw new Error("the app has no execution control");
  return control;
}

/** Runs `OrderWorkflowStart` under the reserved `id` on `app`. */
const reserved = (app: TestApp, id = TASK, text = "go"): Promise<ExecutionOutput> =>
  execute(app, OrderWorkflowStart, { text }, withReservedExecutionId({ threadId: THREAD }, id));

/** A run started on an instance: its call, settled only when it ends. */
interface Started {
  readonly call: Promise<ExecutionOutput>;
}

/** Starts a run under `id` that steps and holds; resolves once it holds. */
async function holding(app: TestApp, id = TASK): Promise<Started> {
  const held = new Promise<void>((resolve) => {
    levers.holdStarted = resolve;
  });
  const call = reserved(app, id, "step, then hold");
  call.catch(() => undefined);
  await held;
  return { call };
}

const stepAndHold = [callTool(Step, { text: "one" }), callTool(Hold, { text: "a job" })] as const;
const done = replyWith(ReceiptDto, { text: "Done." });

const requestOf = (app: TestApp, rootExecutionId = TASK) =>
  app
    .resolve(ExecutionTreeRepository)
    .findByIdInTree({ tenantId: "default", rootExecutionId }, CANCEL_REQUEST_KEY);

describe("#807 AC1: a reserved execution id starts one execution, ever", () => {
  test("the run's id is the reserved one", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(done);
    const [first] = await pair(apps);

    const result = await reserved(first);

    expect(result.executionId).toBe(TASK);
  });

  test("the same id again, on either instance, is ExecutionError.DuplicateExecutionId: nothing runs", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Step, { text: "once" }), done);
    const [first, second] = await pair(apps);
    await reserved(first);

    await expect(reserved(first)).rejects.toBeInstanceOf(ExecutionError.DuplicateExecutionId);
    await expect(reserved(second)).rejects.toBeInstanceOf(ExecutionError.DuplicateExecutionId);
    expect(seen.steps).toEqual(["once"]);
  });

  test("two instances starting one id at once: one runs, the other is refused", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Step, { text: "once" }), done);
    const [first, second] = await pair(apps);

    const calls = await Promise.allSettled([reserved(first), reserved(second)]);

    expect(calls.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = calls.find((call) => call.status === "rejected");
    expect(refused?.reason).toBeInstanceOf(ExecutionError.DuplicateExecutionId);
    expect(seen.steps).toEqual(["once"]);
  });

  test("an id that holds the child separator is refused as well, the id not echoed (#1321d)", () => {
    expect(() => withReservedExecutionId({}, "root/child/x-evil")).toThrow(
      /^a reserved execution id breaks the rule "reserved-separator"$/u,
    );
    expect(() => withReservedExecutionId({}, "root/child/x-evil")).toThrow(RangeError);
  });

  test("an id that is no key's text is refused before any call, the id not echoed", () => {
    expect(() => withReservedExecutionId({}, "x\uD800")).toThrow(RangeError);
    expect(() => withReservedExecutionId({}, "x\uD800")).toThrow(
      /^a reserved execution id breaks the rule "[a-z-]+"$/u,
    );
    expect(() => withReservedExecutionId({}, "x\uD800")).not.toThrow(/x\uD800/u);
  });

  test("a sweep's fence wins: no execution ever starts under the id", async ({ apps }) => {
    const [first, second] = await pair(apps);

    const fenced = await controlOf(first).claimExecutionId({
      executionId: TASK,
      tenantId: "default",
    });
    const again = await controlOf(second).claimExecutionId({ executionId: TASK, tenantId: "acme" });

    expect([fenced, again]).toEqual([true, false]);
    await expect(reserved(second)).rejects.toBeInstanceOf(ExecutionError.DuplicateExecutionId);
  });

  test("a start wins: the fence finds the id taken", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(done);
    const [first, second] = await pair(apps);
    await reserved(first);

    expect(
      await controlOf(second).claimExecutionId({ executionId: TASK, tenantId: "default" }),
    ).toBe(false);
  });
});

describe("#807 AC2: a cancel of one execution tree", () => {
  test("running here: aborted, it rejects as cancelled", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(...stepAndHold);
    const [first] = await pair(apps);
    const { call } = await holding(first);
    const outcome = await controlOf(first).cancelExecution(tree());
    expect(outcome).toBe(ExecutionCancelOutcome.Aborted);
    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.errors).toEqual([]);
    expect(seen.cancels).toHaveLength(1);
  });

  test("running on the other instance: requested, its holder stops within one renewal", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold);
    const [first, second] = await pair(apps);
    const { call } = await holding(first);

    const outcome = await controlOf(second).cancelExecution(tree());
    await clock.advance(seconds(10));

    expect(outcome).toBe(ExecutionCancelOutcome.Requested);
    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.steps).toEqual(["one"]);
  });

  test("another run of its thread is never touched: a thread cancel would stop it", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold, done);
    const [first, second] = await pair(apps);
    const { call } = await holding(first);

    // another task of the same context, not started
    const outcome = await controlOf(second).cancelExecution(tree("task-2"));
    levers.letGo?.();

    expect(outcome).toBe(ExecutionCancelOutcome.AwaitingStart);
    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Finished });
    expect(await requestOf(first, "task-2")).toBeDefined();
  });

  test("before it started: it stops before its first step when it starts", async ({ apps }) => {
    const [first, second] = await pair(apps);

    const outcome = await controlOf(second).cancelExecution(tree());
    const call = reserved(first);

    expect(outcome).toBe(ExecutionCancelOutcome.AwaitingStart);
    await expect(call).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.steps).toEqual([]);
    expect(seen.errors).toEqual([]);
    expect(seen.cancels).toHaveLength(1);
  });

  test("paused: ended here as cancelled, its pause withdrawn — a later answer is refused", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
    const [first, second] = await pair(apps);
    const paused = await reserved(first);

    const outcome = await controlOf(second).cancelExecution(tree());

    expect(paused.status).toBe(ExecutionStatus.Paused);
    expect(outcome).toBe(ExecutionCancelOutcome.Ended);
    await expect(first.resume(answerOf(paused, { approved: true }))).rejects.toBeInstanceOf(
      PauseError.Closed,
    );
    expect(seen.charges).toEqual([]);
    expect(await controlOf(first).executionStateOf(tree())).toEqual({
      status: DurableExecutionStatus.Cancelled,
    });
  });

  test("a cancel of another task of its context leaves a paused run paused", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }), done);
    const [first, second] = await pair(apps);
    const paused = await reserved(first);

    const outcome = await controlOf(second).cancelExecution(tree("task-2"));
    const resumed = await first.resume(answerOf(paused, { approved: true }));

    expect(outcome).toBe(ExecutionCancelOutcome.AwaitingStart);
    expect(resumed.status).toBe(ExecutionStatus.Finished);
    expect(seen.charges).toEqual(["10 USD"]);
  });

  test.for([
    // the state read looks once, the cancel once before it holds the lease, once after
    ["at its first look", 2],
    ["once it holds the lease", 3],
  ] as const)(
    "the thread's paused run another run's %s: this one is ended all the same (#1889), by its own record",
    async ([, from], { apps, mockModel }) => {
      mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
      const [first, second] = await pair(apps);
      const paused = await reserved(first);
      const find = Reflect.get(
        InMemoryPausedExecutionRepository.prototype,
        "findByTenantIdAndThreadId",
      );
      let reads = 0;
      // the state read and the cancel's first look see task-1; once the lease is held, the thread's
      // paused run is another execution's
      vi.spyOn(
        InMemoryPausedExecutionRepository.prototype,
        "findByTenantIdAndThreadId",
      ).mockImplementation(async function (
        this: InMemoryPausedExecutionRepository,
        tenantId,
        threadId,
      ) {
        reads += 1;
        const stored = await find.call(this, tenantId, threadId);
        if (reads < from || stored === undefined) return stored;
        return { ...stored, run: { ...stored.run, runId: "task-other" } };
      });

      const outcome = await controlOf(second).cancelExecution(tree());
      vi.restoreAllMocks();

      expect(outcome).toBe(ExecutionCancelOutcome.Ended);
      // the other run stays as it is: `cancel-without-row.test.ts`, with two real runs on both stores
      expect(await controlOf(first).executionStateOf(tree())).toEqual({
        status: DurableExecutionStatus.Cancelled,
      });
      await expect(first.resume(answerOf(paused, { approved: true }))).rejects.toBeInstanceOf(
        PauseError.Closed,
      );
      expect(seen.charges).toEqual([]);
    },
  );

  test("over already: nothing cancelled, the request withdrawn", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(done);
    const [first, second] = await pair(apps);
    await reserved(first);

    const outcome = await controlOf(second).cancelExecution(tree());

    expect(outcome).toBe(ExecutionCancelOutcome.AlreadyOver);
    expect(await requestOf(first)).toBeUndefined();
    expect(await controlOf(first).executionStateOf(tree())).toMatchObject({
      status: DurableExecutionStatus.Finished,
    });
  });

  test("its ids are keys' text: refused, never echoed, nothing saved", async ({ apps }) => {
    const [first] = await pair(apps);

    await expect(
      controlOf(first).cancelExecution({ ...tree(), rootExecutionId: "x\uD800" }),
    ).rejects.toMatchObject({ code: "validation.dto-invalid" });
    await expect(
      controlOf(first).cancelExecution({ ...tree(), threadId: "x\uD800" }),
    ).rejects.toMatchObject({ code: "execution.invalid-thread-id" });
    await expect(controlOf(first).cancelExecution({ ...tree(), ownerId: "" })).rejects.toThrow(
      /^invalid ExecutionCancelRequest: ownerId: /u,
    );
    expect(await requestOf(first)).toBeUndefined();
  });
});

describe("#1471: a tree asked for with no thread", () => {
  const bare = { tenantId: "default", rootExecutionId: TASK, threadId: undefined };

  test("a claimed id nothing started under: not started, and its cancel waits for a start", async ({
    apps,
  }) => {
    const [first] = await pair(apps);
    await controlOf(first).claimExecutionId({ executionId: TASK, tenantId: "default" });

    expect(await controlOf(first).executionStateOf(bare)).toEqual({
      status: DurableExecutionStatus.NotStarted,
    });
    expect(await controlOf(first).cancelExecution({ ...bare, ownerId: "ann" })).toBe(
      ExecutionCancelOutcome.AwaitingStart,
    );
    expect(await requestOf(first)).toMatchObject({ ownerId: "ann" });
  });

  test("a run that has a record is found by it: read as running, and aborted here", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold);
    const [first] = await pair(apps);
    const run = await holding(first);

    expect(await controlOf(first).executionStateOf(bare)).toEqual({
      status: DurableExecutionStatus.Running,
    });
    expect(await controlOf(first).cancelExecution(bare)).toBe(ExecutionCancelOutcome.Aborted);
    expect((await run.call).status).toBe(ExecutionStatus.Cancelled);
  });

  test("a run whose record is out of reach began when it has a checkpoint: running, its cancel requested", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold);
    const [first] = await pair(apps);
    const run = await holding(first);
    const lost = vi
      .spyOn(StampedExecutionRecordRepository.prototype, "findByTenantIdAndRunId")
      .mockResolvedValue(undefined);

    expect(await controlOf(first).executionStateOf(bare)).toEqual({
      status: DurableExecutionStatus.Running,
    });
    expect(await controlOf(first).cancelExecution(bare)).toBe(ExecutionCancelOutcome.Requested);
    lost.mockRestore();
    await controlOf(first).cancelExecution(tree());
    await run.call;
  });
});

describe("#807 AC2: what a cancel saves", () => {
  test("the request in the tree: when, and who asked — or nobody", async ({ apps, clock }) => {
    const [first, second] = await pair(apps);

    await controlOf(first).cancelExecution({ ...tree(), ownerId: "alice" });
    await controlOf(second).cancelExecution(tree("task-2"));

    expect(await requestOf(first)).toEqual({
      requestedAt: clock.now().toISOString(),
      ownerId: "alice",
    });
    expect(await requestOf(first, "task-2")).toEqual({
      requestedAt: clock.now().toISOString(),
      ownerId: null,
    });
  });
});

describe("#807 AC2: a cancel racing a resume — never both", () => {
  test("resumed first: the decision recorded, then the cancel stops the run", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }), done);
    const [first, second] = await pair(apps);
    const paused = await reserved(first);

    const resumed = await first.resume(answerOf(paused, { approved: true }));
    const outcome = await controlOf(second).cancelExecution(tree());

    expect(resumed.status).toBe(ExecutionStatus.Finished);
    expect(outcome).toBe(ExecutionCancelOutcome.AlreadyOver);
    expect(seen.charges).toEqual(["10 USD"]);
  });

  test("cancelled first: the resume is refused, nothing charged", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(callTool(Charge, { text: "10 USD" }));
    const [first, second] = await pair(apps);
    const paused = await reserved(first);

    await controlOf(second).cancelExecution(tree());
    const resumed = first.resume(answerOf(paused, { approved: true }));

    await expect(resumed).rejects.toBeInstanceOf(PauseError.Closed);
    expect(seen.charges).toEqual([]);
  });

  test("cancelled while the resumed pass runs: it stops, no step after the cancel", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(
      callTool(Charge, { text: "10 USD" }),
      callTool(Hold, { text: "after the charge" }),
      // nothing after: a model call once cancelled would find no script and fail the test
    );
    const [first, second] = await pair(apps);
    const paused = await reserved(first);
    const held = new Promise<void>((resolve) => {
      levers.holdStarted = resolve;
    });

    const resumed = first.resume(answerOf(paused, { approved: true }));
    resumed.catch(() => undefined);
    await held;
    const outcome = await controlOf(second).cancelExecution(tree());
    levers.letGo?.();

    expect(outcome).toBe(ExecutionCancelOutcome.Requested);
    await expect(resumed).resolves.toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(seen.charges).toEqual(["10 USD"]);
    expect(seen.steps).toEqual([]);
    expect(await controlOf(first).executionStateOf(tree())).toEqual({
      status: DurableExecutionStatus.Cancelled,
    });
  });
});

describe("#807 AC3: where a tree is, from its durable records", () => {
  test("not started, running, paused, finished — read on any instance", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold, callTool(Charge, { text: "5 USD" }), done);
    const [first, second] = await pair(apps);
    const states = controlOf(second);

    const before = await states.executionStateOf(tree());
    const { call } = await holding(first);
    const running = await states.executionStateOf(tree());
    levers.letGo?.();
    const paused = await call;
    const waiting = await states.executionStateOf(tree());
    const resumed = await first.resume(answerOf(paused, { approved: true }));
    const finished = await states.executionStateOf(tree());

    expect(before).toEqual({ status: DurableExecutionStatus.NotStarted });
    expect(running).toEqual({ status: DurableExecutionStatus.Running });
    expect(waiting).toMatchObject({
      status: DurableExecutionStatus.Paused,
      pending: [{ pauseId: paused.pending[0]?.pauseId, target: expect.any(String) as string }],
    });
    // #1321d: the tree's checkpoints went with its end, so the record answers: the finish is the last
    // node of its route, the output its masked finish line, the spend its cost — no tokens
    expect(finished).toEqual({
      status: DurableExecutionStatus.Finished,
      finish: "receipt-workflow-finish",
      output: { text: "Done." },
      spentUsd: resumed.spend.totalUsd,
    });
  });

  test("a run whose record is out of reach is running while its checkpoint shows it began", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(...stepAndHold, done);
    const [first, second] = await pair(apps);
    const { call } = await holding(first);
    vi.spyOn(
      StampedExecutionRecordRepository.prototype,
      "findByTenantIdAndRunId",
    ).mockResolvedValue(undefined);

    const state = await controlOf(second).executionStateOf(tree());
    vi.restoreAllMocks();
    levers.letGo?.();
    await call;

    expect(state).toEqual({ status: DurableExecutionStatus.Running });
  });

  test("a finished record whose checkpoint is gone reads finished from the record (#1321d)", async ({
    apps,
    mockModel,
  }) => {
    mockModel(Clerk).thenReturn(done);
    const [first, second] = await pair(apps);
    await reserved(first);
    vi.spyOn(MemorySaver.prototype, "getTuple").mockResolvedValue(undefined);

    const state = await controlOf(second).executionStateOf(tree());

    expect(state).toMatchObject({
      status: DurableExecutionStatus.Finished,
      finish: "receipt-workflow-finish",
      output: { text: "Done." },
    });
    expect((state as { output: unknown }).output).toBeInstanceOf(ReceiptDto);
  });

  test("a record a guard stopped is a failure with its reason", async ({ apps }) => {
    const [first] = await pair(apps);
    const guarded = {
      id: "r-1",
      runId: TASK,
      threadId: THREAD,
      tenantId: "default",
      status: "guarded",
      stopReason: "blocked by a guardrail",
    };
    vi.spyOn(
      StampedExecutionRecordRepository.prototype,
      "findByTenantIdAndRunId",
    ).mockResolvedValue(guarded as never);

    expect(await controlOf(first).executionStateOf(tree())).toEqual({
      status: DurableExecutionStatus.Failed,
      reason: "blocked by a guardrail",
    });
  });

  test("a store that does not answer fails the read, never reads as not started", async ({
    apps,
  }) => {
    const [first] = await pair(apps);
    vi.spyOn(
      InMemoryPausedExecutionRepository.prototype,
      "findByTenantIdAndThreadId",
    ).mockRejectedValue(new Error("the pause store does not answer"));

    await expect(controlOf(first).executionStateOf(tree())).rejects.toThrow(
      "the pause store does not answer",
    );
  });

  test("a failure, with its record's reason", async ({ apps, mockModel }) => {
    mockModel(Clerk).thenReturn(callTool(Step, { text: "one" }));
    const [first, second] = await pair(apps);
    await expect(reserved(first)).rejects.toThrow();

    expect(await controlOf(second).executionStateOf(tree())).toMatchObject({
      status: DurableExecutionStatus.Failed,
      reason: expect.any(String) as string,
    });
  });
});

describe("#1863: answeredWithin", () => {
  const req = { tenantId: "t", rootExecutionId: "r", threadId: "th" };

  it("returns end directly without sleeping when endsWithin is undefined", async () => {
    const clock = new VirtualClock();
    const sleep = vi.spyOn(clock, "sleep");
    const outcome = await answeredWithin(clock, req, Promise.resolve(ExecutionCancelOutcome.Ended));
    expect(outcome).toBe(ExecutionCancelOutcome.Ended);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("returns the outcome and aborts the timer when end finishes before endsWithin", async () => {
    const clock = new VirtualClock();
    const sleep = vi.spyOn(clock, "sleep");
    const outcome = await answeredWithin(
      clock,
      { ...req, endsWithin: seconds(5) },
      Promise.resolve(ExecutionCancelOutcome.Ended),
    );
    expect(outcome).toBe(ExecutionCancelOutcome.Ended);
    expect(sleep.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it("returns Requested when endsWithin expires and reports late rejection to onLateFailure", async () => {
    const clock = new VirtualClock();
    let rejectEnd = (_e: unknown): void => undefined;
    const end = new Promise<ExecutionCancelOutcome>((_res, rej) => {
      rejectEnd = rej;
    });
    const onLateFailure = vi.fn();
    const call = answeredWithin(clock, { ...req, endsWithin: seconds(1), onLateFailure }, end);
    await clock.advance(seconds(1));
    expect(await call).toBe(ExecutionCancelOutcome.Requested);

    const late = new Error("late undo boom");
    rejectEnd(late);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(onLateFailure).toHaveBeenCalledExactlyOnceWith(late);

    // Without onLateFailure, a late rejection is still handled (no unhandledRejection)
    const unhandled: unknown[] = [];
    const listener = (r: unknown): void => {
      unhandled.push(r);
    };
    process.on("unhandledRejection", listener);
    try {
      let rejectQuiet = (_e: unknown): void => undefined;
      const endQuiet = new Promise<ExecutionCancelOutcome>((_res, rej) => {
        rejectQuiet = rej;
      });
      const callQuiet = answeredWithin(clock, { ...req, endsWithin: seconds(1) }, endQuiet);
      await clock.advance(seconds(1));
      expect(await callQuiet).toBe(ExecutionCancelOutcome.Requested);
      rejectQuiet(new Error("quiet boom"));
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});
