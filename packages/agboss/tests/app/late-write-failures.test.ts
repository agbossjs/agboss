/**
 * #1852 (H1): a late write that fails never counts as stored.
 * - Transient error: retried while the lease is held so the compensation entry reaches the checkpoint.
 * - Final refusal (non-transient / incompatible graph / exhausted retries): registry entry is not
 *   forgotten and the execution is held with `EffectOutcomeUnknown` naming the step.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, vi } from "vitest";
import {
  Action,
  Application,
  Idempotency,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { WorkflowStartTextDto } from "../../src/dto/index.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { testWith, TestConcurrency, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { paid, PrimaryPay, ran } from "./fixtures/unsealed-call.workflow.js";

const file = sqliteFilePerTest();

function sql(text: string, ...values: string[]): number {
  const db = new DatabaseSync(file.path);
  try {
    return Number(db.prepare(text).run(...values).changes);
  } finally {
    db.close();
  }
}

let bookStarted = false;
let releaseBook: () => void = () => undefined;
let bookGate: Promise<void> = Promise.resolve();

@Action({
  name: "lwf-held-pay-action",
  description: "Hits a hold",
  effect: "at-least-once",
  reason: "test",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
  deps: [Idempotency],
})
class HeldPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    await new PrimaryPay(this.idempotency).execute();
  }
}

@Action({
  name: "lwf-undo-action",
  description: "Undoes late booking",
  effect: "idempotent",
  timeout: seconds(30),
  input: { message: WorkflowStartTextDto },
})
class UndoBook {
  execute(): Promise<void> {
    ran.push("undone first");
    return Promise.resolve();
  }
}

@Action({
  name: "lwf-book-action",
  description: "Books late",
  effect: "at-least-once",
  reason: "test",
  timeout: hours(2),
  input: { message: WorkflowStartTextDto },
  compensateWith: UndoBook,
})
class BookFirst {
  async execute(): Promise<void> {
    bookStarted = true;
    await bookGate;
    ran.push("booked first");
  }
}

function flowOf(name: string, make: (start: Class, finish: Class) => unknown[]) {
  @WorkflowStart({
    name: `${name}-start-workflow-start`,
    description: name,
    input: WorkflowStartTextDto,
  })
  class Start {}
  @WorkflowFinish({
    name: `${name}-finish-workflow-finish`,
    description: name,
    output: WorkflowStartTextDto,
  })
  class Finish {}
  @Workflow({
    name: `${name}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: make(Start, Finish) as never,
  })
  class Flow {}
  return { start: Start, flow: Flow };
}

const seed = flowOf("lwf-seed", (s, f) => [onStart(s).toAction(PrimaryPay).toFinish(f)]);
const held = flowOf("lwf-held", (s, f) => [
  onStart(s)
    .inParallel([toAction(HeldPay), toAction(BookFirst)])
    .join()
    .toFinish(f),
]);

@Application({
  name: "lwf-app-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "LWF_PII_SECRET" } }),
  workflows: [seed, held].map((x) => x.flow),
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class LwfAppApplication {}

const pair = testWith(LwfAppApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
  instances: 2,
});

afterEach(() => {
  vi.restoreAllMocks();
  paid.length = 0;
  ran.length = 0;
  bookStarted = false;
  releaseBook = () => undefined;
  bookGate = Promise.resolve();
});

const D = String.raw`\"d\":\"`;
const lock = () => sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", D, `${D}AAAA`);
const unlock = () => sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", `${D}AAAA`, D);

const sweeps = async (clock: VirtualClock, count: number) => {
  for (let i = 0; i < count * 6; i += 1) await clock.advance(seconds(5));
};

async function lockedOrder(app: TestApp): Promise<void> {
  await execute(app, seed.start, { text: "x" });
  expect(lock()).toBeGreaterThan(0);
}

describe("#1852 late write failure handling (H1)", () => {
  pair(
    "retries a transient putWrites failure so the booked effect is undone on cancel",
    async ({ apps, clock }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await first.ready();
      await second.ready();
      await lockedOrder(first);

      bookGate = new Promise<void>((resolve) => {
        releaseBook = resolve;
      });

      const run = execute(first, held.start, { text: "x" }, { threadId: "t-lwf-retry" }).catch(
        () => undefined,
      );
      await until(() => bookStarted, "book to start");
      for (let i = 0; i < 100; i += 1) await new Promise(setImmediate);

      const origPutWrites = Object.getOwnPropertyDescriptor(
        SqliteCheckpointSaver.prototype,
        "putWrites",
      )?.value as SqliteCheckpointSaver["putWrites"];
      let failedOnce = false;
      vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites").mockImplementation(function (
        this: SqliteCheckpointSaver,
        ...args: Parameters<SqliteCheckpointSaver["putWrites"]>
      ) {
        if (!failedOnce) {
          failedOnce = true;
          return Promise.reject(new Error("transient sqlite write error"));
        }
        return origPutWrites.apply(this, args);
      });

      releaseBook();
      await run;
      for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);

      unlock();
      await second.cancel("t-lwf-retry");
      await sweeps(clock, 6);

      const heldAfter = await second.listHeld();
      expect({
        failedOnce,
        booked: ran.includes("booked first"),
        undone: ran.includes("undone first"),
        heldCount: heldAfter.items.length,
      }).toEqual({
        failedOnce: true,
        booked: true,
        undone: true,
        heldCount: 0,
      });
    },
  );

  pair(
    "holds execution with effect-outcome-unknown naming the step on final late-write refusal",
    async ({ apps }) => {
      const [first, second] = apps;
      if (first === undefined || second === undefined) throw new Error("two instances");
      await first.ready();
      await second.ready();
      await lockedOrder(first);

      bookGate = new Promise<void>((resolve) => {
        releaseBook = resolve;
      });

      const run = execute(first, held.start, { text: "x" }, { threadId: "t-lwf-final" }).catch(
        () => undefined,
      );
      await until(() => bookStarted, "book to start");
      for (let i = 0; i < 100; i += 1) await new Promise(setImmediate);

      vi.spyOn(SqliteCheckpointSaver.prototype, "putWrites").mockRejectedValue(
        new TypeError("non-transient late write refusal"),
      );

      releaseBook();
      await run;
      for (let i = 0; i < 20; i += 1) await new Promise(setImmediate);

      const heldNow = await second.listHeld();
      expect(heldNow.items.length).toBe(1);
      const firstHeld = heldNow.items[0];
      expect(firstHeld?.reason).toBe(HoldReason.EffectOutcomeUnknown);
      const { unknownEffectsOf } =
        await import("../../src/flow/runtime/compensation/unknown-effects.js");
      const { ExecutionTreeRepository } =
        await import("../../src/infrastructure/execution-tree.repository.js");
      const found = await unknownEffectsOf({
        trees: second.resolve(ExecutionTreeRepository),
        tree: { tenantId: "default", rootExecutionId: firstHeld?.executionId ?? "" },
      });
      expect(found.effects.some((effect) => effect.name.includes("lwf-book-action"))).toBe(true);
    },
  );
});
