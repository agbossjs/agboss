/**
 * #1852: integration matrix across ways a pass exits while an undoable sibling step is still
 * running (Immediate pause, AfterStep pause, hold, cancel, stop, failure, question to a person,
 * shutdown), verifying late write persistence, immediate question delivery, held-stop ordering,
 * lease left to expire on shutdown, and recovery after a process dies during the wait.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, vi } from "vitest";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import {
  Action,
  Application,
  Channel,
  ChannelOutcome,
  ExecutionContext,
  ExecutionLeaseRepository,
  ExecutionStatus,
  ExternalTask,
  Idempotency,
  InterruptMode,
  OutboundRecovery,
  PauseRespondent,
  Reconciliation,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type ChannelAsk,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { HELD_STOP_KEY } from "../../src/app/interrupt-requests.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, TestConcurrency, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction, toExternalTask } from "../helpers/flow.js";
import { RecordingLogger, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";

const file = sqliteFilePerTest();
const events: string[] = [];
const state = {
  gate: () => Promise.resolve(),
  trigger: () => Promise.resolve(),
  begun: 0,
  questionSent: false,
  failedPays: 0,
  memoryLocked: false,
};

function resetState(): void {
  events.length = 0;
  state.gate = () => Promise.resolve();
  state.trigger = () => Promise.resolve();
  state.begun = 0;
  state.questionSent = false;
  state.failedPays = 0;
  state.memoryLocked = false;
  resetLogged();
}

function sql(text: string, ...values: string[]): number {
  const database = new DatabaseSync(file.path);
  try {
    return Number(database.prepare(text).run(...values).changes);
  } finally {
    database.close();
  }
}

const ENVELOPE = String.raw`\"d\":\"`;
const lockSqlite = () =>
  sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", ENVELOPE, `${ENVELOPE}AAAA`);
const unlockSqlite = () =>
  sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", `${ENVELOPE}AAAA`, ENVELOPE);
const lockMemory = () => {
  state.memoryLocked = true;
  const descriptor = Object.getOwnPropertyDescriptor(
    InMemoryOutboundCallRepository.prototype,
    "findByKey",
  );
  const original = descriptor?.value as InMemoryOutboundCallRepository["findByKey"] | undefined;
  if (original === undefined) throw new Error("findByKey missing");
  vi.spyOn(InMemoryOutboundCallRepository.prototype, "findByKey").mockImplementation(function (
    this: InMemoryOutboundCallRepository,
    key,
  ) {
    if (state.memoryLocked)
      return Promise.reject(
        new CheckpointUnsealError({ reason: UnsealReason.Malformed, subject: "an outbound call" }),
      );
    return original.call(this, key);
  });
};
const unlockMemory = () => {
  state.memoryLocked = false;
};

const base = {
  timeout: hours(2),
  effect: "at-least-once",
  reason: "a test double",
  input: { message: WorkflowStartTextDto },
} as const;

@Action({
  name: "matrix-undo-action",
  description: "Undoes the booking",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class MatrixUndo {
  execute(): Promise<void> {
    events.push("undone");
    return Promise.resolve();
  }
}

@Action({
  ...base,
  name: "matrix-book-action",
  description: "Books while ignoring abort until released",
  compensateWith: MatrixUndo,
})
class MatrixBook {
  async execute(): Promise<void> {
    state.begun += 1;
    events.push("book-start");
    await state.gate();
    events.push("booked");
  }
}

@Action({ ...base, name: "matrix-trigger-action", description: "Triggers the exit condition" })
class MatrixTrigger {
  async execute(): Promise<void> {
    await state.trigger();
  }
}

@Action({
  ...base,
  name: "matrix-seed-pay-action",
  description: "Seeds an outbound call",
  deps: [Idempotency],
})
class MatrixSeedPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await this.idempotency.sendOnce({
      name: "seed-pay",
      key: "order:matrix",
      target: "payments",
      request: { order: 1 },
      timeout: seconds(5),
      ttl: Ttl.Forever,
      recovery: OutboundRecovery.permanentLookup<{ id: string }>(() =>
        Promise.resolve(Reconciliation.unknown("none")),
      ),
      send: () => Promise.resolve({ id: "pay-1" }),
    });
  }
}

@Action({
  ...base,
  name: "matrix-held-pay-action",
  description: "Meets an unreadable call",
  deps: [Idempotency],
})
class MatrixHeldPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    try {
      await new MatrixSeedPay(this.idempotency).execute();
    } catch (error) {
      state.failedPays += 1;
      throw error;
    }
  }
}

@ExternalTask({
  name: "matrix-approval-task-external-task",
  description: "Asks a person",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(1),
})
class MatrixApprovalTask {}

@Channel({
  name: "matrix-approval-channel",
  description: "Records when the question went out",
  target: MatrixApprovalTask,
  ttl: hours(1),
})
class MatrixApprovalChannel {
  send(
    _ask: ChannelAsk<typeof MatrixApprovalTask>,
  ): Promise<ChannelOutcome<typeof MatrixApprovalTask>> {
    state.questionSent = true;
    events.push("question-sent");
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;

function flowOf(name: string, make: (s: Class, f: Class) => unknown[]) {
  @WorkflowStart({ name: `${name}-workflow-start`, description: name, input: WorkflowStartTextDto })
  class Start {}
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: name,
    output: WorkflowStartTextDto,
  })
  class Finish {}
  @Workflow({ ...settings, name: `${name}-workflow`, flow: make(Start, Finish) as never })
  class Flow {}
  return { start: Start, flow: Flow };
}

@Action({
  ...base,
  name: "matrix-cancel-after-book-action",
  description: "Books then triggers cancel/pause/stop while ignoring abort",
  compensateWith: MatrixUndo,
  deps: [ExecutionContext],
})
class MatrixLateSingle {
  async execute(): Promise<void> {
    state.begun += 1;
    events.push("book-start");
    await state.trigger();
    await state.gate();
    events.push("booked");
  }
}

@Action({
  ...base,
  name: "matrix-after-action",
  description: "Follow-up step so AfterStep pause parks before finish",
})
class MatrixAfter {
  execute(): Promise<void> {
    events.push("after");
    return Promise.resolve();
  }
}

function makeMatrixApp(store: "memory" | "sqlite") {
  const prefix = `mx-${store}`;
  const seedFlow = flowOf(`${prefix}-seed`, (s, f) => [
    onStart(s).toAction(MatrixSeedPay).toFinish(f),
  ]);
  const pairFlow = flowOf(`${prefix}-pair`, (s, f) => [
    onStart(s)
      .inParallel([toAction(MatrixTrigger), toAction(MatrixBook)])
      .join()
      .toFinish(f),
  ]);
  const holdFlow = flowOf(`${prefix}-hold`, (s, f) => [
    onStart(s)
      .inParallel([toAction(MatrixHeldPay), toAction(MatrixBook)])
      .join()
      .toFinish(f),
  ]);
  const askFlow = flowOf(`${prefix}-ask`, (s, f) => [
    onStart(s)
      .inParallel([toExternalTask(MatrixApprovalTask), toAction(MatrixBook)])
      .join()
      .toFinish(f),
  ]);
  const singleFlow = flowOf(`${prefix}-single`, (s, f) => [
    onStart(s).toAction(MatrixLateSingle).toAction(MatrixAfter).toFinish(f),
  ]);

  @Application({
    name: `late-steps-matrix-${store}-application`,
    version: "1.0.0",
    modelProvider: TestModelProvider,
    ...(store === "sqlite"
      ? { storage: sqliteTestStorage({ pii: { secret: "MATRIX_SECRET_0123456789" } }) }
      : {}),
    channels: [MatrixApprovalChannel],
    workflows: [seedFlow, pairFlow, holdFlow, askFlow, singleFlow].map((w) => w.flow),
    budgets: TEST_BUDGETS,
    providers: [RecordingLogger],
    retention: { executionRecords: hours(24) },
  })
  class MatrixApplication {}

  return {
    application: MatrixApplication,
    seedFlow,
    pairFlow,
    holdFlow,
    askFlow,
    singleFlow,
    lock: store === "sqlite" ? lockSqlite : lockMemory,
    unlock: store === "sqlite" ? unlockSqlite : unlockMemory,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetState();
});

const THREAD = "t-matrix";
const sweeps = async (clock: VirtualClock, count: number) => {
  // Advance in 5 s steps so background lease renewals (every 7.5 s) keep running during waits.
  for (let i = 0; i < count * 6; i += 1) await clock.advance(seconds(5));
};
const turns = async (count: number) => {
  for (let i = 0; i < count; i += 1) await new Promise(setImmediate);
};
const gate = () => {
  let open: () => void = () => undefined;
  const p = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { p, open };
};

for (const store of ["memory", "sqlite"] as const) {
  const { application, seedFlow, pairFlow, holdFlow, askFlow, singleFlow, unlock } =
    makeMatrixApp(store);
  const test = testWith(application, { storage: "listed", concurrency: TestConcurrency.Real });
  const pair = testWith(application, {
    storage: "listed",
    concurrency: TestConcurrency.Real,
    instances: 2,
  });

  async function locked(app: TestApp): Promise<void> {
    await execute(app, seedFlow.start, { text: "x" });
    if (store === "sqlite") {
      expect(lockSqlite()).toBeGreaterThan(0);
    } else {
      lockMemory();
    }
  }

  describe(`#1852 matrix (${store}): ways out with a late undoable step`, () => {
    for (const mode of [InterruptMode.Immediate, InterruptMode.AfterStep] as const)
      for (const sweepCount of [0, 1, 3] as const)
        pair(
          `pause (${mode}), late step returns after ${String(sweepCount)} sweeps, then second instance cancels`,
          async ({ apps, clock }) => {
            const [first, second] = apps;
            if (first === undefined || second === undefined) throw new Error("two instances");
            await first.ready();
            await second.ready();
            const g = gate();
            state.gate = () => g.p;
            state.trigger = async () => {
              await first.pause(THREAD, { mode });
            };
            const run = execute(first, singleFlow.start, { text: "x" }, { threadId: THREAD }).catch(
              (e: unknown) => e,
            );
            await until(() => state.begun > 0, "book to start");
            await turns(40);
            await sweeps(clock, sweepCount);
            g.open();
            const outcome = await run;
            expect((outcome as { status?: string }).status).toBe(ExecutionStatus.Paused);
            await second.cancel(THREAD);
            await sweeps(clock, 4);
            expect(events).toContain("booked");
            expect(events).toContain("undone");
          },
        );

    for (const sweepCount of [0, 1, 3] as const)
      test(`hold: waits until running sibling returns after ${String(sweepCount)} sweeps, then hold is reported and cancel undoes it`, async ({
        app,
        clock,
      }) => {
        await locked(app);
        const g = gate();
        state.gate = () => g.p;
        let resolved = false;
        const run = execute(app, holdFlow.start, { text: "x" }, { threadId: THREAD }).then(
          (out) => {
            resolved = true;
            return out;
          },
          (error: unknown) => {
            resolved = true;
            throw error;
          },
        );
        await until(() => state.begun > 0 && state.failedPays > 0, "hold while sibling runs");
        await turns(60);
        await sweeps(clock, sweepCount);
        expect(resolved).toBe(false);
        g.open();
        const out = await run;
        expect((out as { isHeld?: boolean }).isHeld).toBe(true);
        unlock();
        await app.cancel(THREAD);
        await sweeps(clock, 4);
        expect(events).toContain("booked");
        expect(events).toContain("undone");
      });

    test("cancel: waits for late step, stores write, undoes it once", async ({ app }) => {
      const g = gate();
      state.gate = () => g.p;
      state.trigger = async () => {
        await app.cancel(THREAD);
      };
      const run = execute(app, singleFlow.start, { text: "x" }, { threadId: THREAD });
      await until(() => state.begun > 0, "book to start");
      await turns(30);
      g.open();
      const out = await run;
      expect(out.status).toBe(ExecutionStatus.Cancelled);
      expect(events).toEqual(["book-start", "booked", "undone"]);
    });

    test("stop: waits for late step, keeps what it did, never undoes it", async ({ app }) => {
      const g = gate();
      state.gate = () => g.p;
      state.trigger = async () => {
        await app.stop(THREAD, { mode: InterruptMode.Immediate });
      };
      const run = execute(app, singleFlow.start, { text: "x" }, { threadId: THREAD });
      await until(() => state.begun > 0, "book to start");
      await turns(30);
      g.open();
      const out = await run;
      expect(out.status).toBe(ExecutionStatus.Stopped);
      expect(events).toEqual(["book-start", "booked"]);
    });

    test("failure: waits for late sibling step, stores its write, undoes it before failing", async ({
      app,
    }) => {
      const g = gate();
      state.gate = () => g.p;
      state.trigger = () => Promise.reject(new Error("sibling exploded"));
      const run = execute(app, pairFlow.start, { text: "x" }, { threadId: THREAD }).catch(
        (e: unknown) => e,
      );
      await until(() => state.begun > 0, "book to start");
      await turns(30);
      g.open();
      const error = await run;
      expect(error).toBeInstanceOf(Error);
      expect(events).toContain("booked");
      expect(events).toContain("undone");
    });

    test("question to a person: goes out immediately while sibling step still runs", async ({
      app,
    }) => {
      const g = gate();
      state.gate = () => g.p;
      let resolved = false;
      const run = execute(app, askFlow.start, { text: "x" }, { threadId: THREAD }).then((out) => {
        resolved = true;
        return out;
      });
      await until(() => state.questionSent && state.begun > 0, "question sent while sibling runs");
      expect(resolved).toBe(false);
      g.open();
      const out = await run;
      expect(out.status).toBe(ExecutionStatus.Paused);
      expect(events.indexOf("question-sent")).toBeLessThan(events.indexOf("booked"));
    });

    test("shutdown while step still runs past shutdownTimeout: lease is NOT released", async ({
      app,
      clock,
    }) => {
      await app.ready();
      const g = gate();
      state.gate = () => g.p;
      const releaseSpy = vi.spyOn(app.resolve(ExecutionLeaseRepository), "release");
      const run = execute(app, singleFlow.start, { text: "x" }, { threadId: THREAD }).catch(
        () => undefined,
      );
      await until(() => state.begun > 0, "book to start");
      const closing = app.close({ timeout: seconds(1) });
      await clock.advance(seconds(2));
      await closing;
      await run;
      expect(releaseSpy).not.toHaveBeenCalled();
      g.open();
    });

    test("held-stop key prevents undo in every case", async ({ app, clock }) => {
      await locked(app);
      const g = gate();
      state.gate = () => g.p;
      const run = execute(app, holdFlow.start, { text: "x" }, { threadId: THREAD });
      await until(() => state.begun > 0 && state.failedPays > 0, "hold while sibling runs");
      g.open();
      const out = await run;
      expect((out as { isHeld?: boolean }).isHeld).toBe(true);
      // Decided rule (#1341): held-stop state lives on the fence row (isHeldStop), set by requestStop while held.
      await app
        .resolve(ExecutionLeaseRepository)
        .requestStop(
          { tenantId: "default", rootExecutionId: out.executionId },
          InterruptMode.AfterStep,
        );
      await app
        .resolve(ExecutionTreeRepository)
        .saveIfAbsentInTree(
          { tenantId: "default", rootExecutionId: out.executionId },
          HELD_STOP_KEY,
          {
            requestedAt: new Date().toISOString(),
            ownerId: null,
            reason: "operator stopped held tree",
          },
        );
      unlock();
      await app.cancel(THREAD);
      await sweeps(clock, 4);
      expect(events).not.toContain("undone");
    });

    pair(
      "process dies during the wait: taker resumes from stored writes and meets hold again",
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await first.ready();
        await second.ready();
        await locked(first);
        const g = gate();
        state.gate = () => g.p;
        const run = execute(first, holdFlow.start, { text: "x" }, { threadId: THREAD }).catch(
          () => undefined,
        );
        await until(() => state.begun > 0 && state.failedPays > 0, "hold while sibling runs");
        const closing = first.close({ timeout: seconds(1) });
        await clock.advance(seconds(2));
        await closing;
        g.open();
        await run;

        await until(async () => {
          await clock.advance(SWEEP_EVERY);
          return (await second.listHeld()).items.length === 1;
        }, "second instance to meet the hold again");
        expect((await second.listHeld()).items).toHaveLength(1);
      },
    );
  });
}
