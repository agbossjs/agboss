/**
 * #1852: a booking running beside a sibling that raises a hold (or fails) must have its late
 * completion stored so a later cancel (same instance or a second instance) undoes it once.
 * Rewritten from the zz-sibling proof so it never awaits `execute` before the late booking returns.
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
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { testWith, TestConcurrency, type VirtualClock } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute, onStart, toAction } from "../helpers/flow.js";
import { RecordingLogger, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  booking,
  paid,
  PrimaryPay,
  ran,
  RefusingAction,
} from "./fixtures/unsealed-call.workflow.js";

const file = sqliteFilePerTest();
const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 1000 } },
} as const;
const base = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double",
  input: { message: WorkflowStartTextDto },
} as const;

function sql(text: string, ...values: string[]): number {
  const database = new DatabaseSync(file.path);
  try {
    return Number(database.prepare(text).run(...values).changes);
  } finally {
    database.close();
  }
}

const gates: { first: () => Promise<unknown>; second: () => Promise<unknown> } = {
  first: () => Promise.resolve(),
  second: () => Promise.resolve(),
};
let failedPays = 0;
const begun: string[] = [];

@Action({ ...base, name: "held-pay-action", description: "Pays", deps: [Idempotency] })
class HeldPay {
  constructor(private readonly idempotency: Idempotency) {}
  async execute(): Promise<void> {
    try {
      await new PrimaryPay(this.idempotency).execute();
    } catch (error) {
      failedPays += 1;
      throw error;
    }
  }
}

const undoOf = (name: string) => {
  @Action({
    timeout: seconds(30),
    effect: "idempotent",
    input: { message: WorkflowStartTextDto },
    name: `undo-${name}-action`,
    description: "Undoes",
  })
  class Undo {
    execute(): Promise<void> {
      ran.push(`undone ${name}`);
      return Promise.resolve();
    }
  }
  return Undo;
};

const bookOf = (name: "first" | "second") => {
  @Action({
    ...base,
    name: `book-${name}-action`,
    description: "Books",
    compensateWith: undoOf(name),
    timeout: hours(2),
  })
  class Book {
    async execute(): Promise<void> {
      begun.push(`${name} beside ${String(failedPays)} failed pays`);
      await gates[name]();
      ran.push(`booked ${name}`);
    }
  }
  return Book as Class;
};

const FirstBook = bookOf("first");
const SecondBook = bookOf("second");

function flowOf(name: string, make: (start: Class, finish: Class) => unknown[]) {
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

const seed = flowOf("zd-seed", (s, f) => [onStart(s).toAction(PrimaryPay).toFinish(f)]);
const besideFailure = flowOf("zs-failure", (s, f) => [
  onStart(s)
    .inParallel([toAction(RefusingAction), toAction(FirstBook)])
    .join()
    .toFinish(f),
]);
const two = flowOf("zd-two", (s, f) => [
  onStart(s)
    .inParallel([toAction(HeldPay), toAction(FirstBook), toAction(SecondBook)])
    .join()
    .toFinish(f),
]);

@Application({
  name: "late-sibling-hold-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  storage: sqliteTestStorage({ pii: { secret: "ZD_PII_SECRET" } }),
  workflows: [seed, besideFailure, two].map((one) => one.flow),
  budgets: TEST_BUDGETS,
  providers: [RecordingLogger],
  retention: { executionRecords: hours(24) },
})
class LateSiblingApplication {}

const test = testWith(LateSiblingApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
});
const pair = testWith(LateSiblingApplication, {
  storage: "listed",
  concurrency: TestConcurrency.Real,
  instances: 2,
});

afterEach(() => {
  vi.restoreAllMocks();
  paid.length = 0;
  ran.length = 0;
  failedPays = 0;
  begun.length = 0;
  booking.during = undefined;
  gates.first = gates.second = () => Promise.resolve();
  resetLogged();
});

const D = String.raw`\"d\":\"`;
const lock = () => sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", D, `${D}AAAA`);
const unlock = () => sql("UPDATE outbound_calls SET record = replace(record, ?, ?)", `${D}AAAA`, D);
const T = "t-late-sibling";

const sweeps = async (clock: VirtualClock, count: number) => {
  // Advance in 5 s steps so background lease renewals (every 7.5 s) fire while a pass waits.
  for (let i = 0; i < count * 6; i += 1) await clock.advance(seconds(5));
};
const turns = async (count: number) => {
  for (let i = 0; i < count; i += 1) await new Promise(setImmediate);
};
async function lockedOrder(app: TestApp): Promise<void> {
  await execute(app, seed.start, { text: "x" });
  expect(lock()).toBeGreaterThan(0);
}

describe("#1852: a booking still running when its sibling ends the tree", () => {
  for (const [what, flow] of [
    ["a real failure (control)", besideFailure],
    ["a hold", two],
  ] as const)
    test(`${what}: the booking ends later, the tree is cancelled: undone`, async ({
      app,
      clock,
    }) => {
      await lockedOrder(app);
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      gates.first = () => gate;
      gates.second = () => Promise.reject(new Error("not booked"));
      const run = execute(app, flow.start, { text: "x" }, { threadId: T }).catch(() => undefined);
      await until(() => begun.length > 0, "the booking to begin");
      await turns(400);
      open();
      await run;
      await turns(50);
      unlock();
      await app.cancel(T);
      await sweeps(clock, 6);
      expect(ran.filter((one) => one === "booked first").length).toBeGreaterThan(0);
      expect(ran).toContain("undone first");
    });
});

describe("#1852: one hold, a booking still running, the clock moves on before it returns", () => {
  for (const count of [0, 1, 3])
    test(`${String(count)} sweeps before the booking returns: cancelled, undone`, async ({
      app,
      clock,
    }) => {
      await lockedOrder(app);
      let open: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      gates.first = () => gate;
      gates.second = () => Promise.reject(new Error("not booked"));
      // Do not await `execute` before `open()`: under #1852 it waits for the running booking.
      const run = execute(app, two.start, { text: "x" }, { threadId: T }).catch(() => undefined);
      await until(() => begun.length > 0 && failedPays > 0, "hold while booking runs");
      await turns(50);
      await sweeps(clock, count);
      open();
      await run;
      await turns(50);
      unlock();
      await app.cancel(T);
      await sweeps(clock, 6);
      expect(ran).toEqual(["booked first", "undone first"]);
    });

  pair("0 sweeps, then the cancel from a second instance: undone", async ({ apps, clock }) => {
    const [first, second] = apps;
    if (first === undefined || second === undefined) throw new Error("two instances run");
    await first.ready();
    await second.ready();
    await lockedOrder(first);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    gates.first = () => gate;
    gates.second = () => Promise.reject(new Error("not booked"));
    const run = execute(first, two.start, { text: "x" }, { threadId: T }).catch(() => undefined);
    await until(() => begun.length > 0 && failedPays > 0, "hold while booking runs");
    await turns(50);
    open();
    await run;
    await turns(50);
    unlock();
    await second.cancel(T);
    await sweeps(clock, 6);
    expect(ran).toEqual(["booked first", "undone first"]);
  });
});

describe("#1852: held, lifted and held again, a booking late both times", () => {
  for (const isBookedFirst of [false, true])
    test(`the first pass ${isBookedFirst ? "booked late too (#1852: stored, not run again)" : "booked nothing"}: cancelled, undone`, async ({
      app,
      clock,
    }) => {
      await lockedOrder(app);
      const opens: (() => void)[] = [];
      gates.first = () =>
        new Promise<void>((resolve, reject) => {
          opens.push(
            opens.length === 0 && !isBookedFirst
              ? () => {
                  reject(new Error("not booked"));
                }
              : resolve,
          );
        });
      gates.second = () => Promise.reject(new Error("not booked"));
      const firstRun = execute(app, two.start, { text: "x" }, { threadId: T }).catch(
        () => undefined,
      );
      await until(() => opens.length >= 1 && failedPays >= 1, "first hold while booking runs");
      await turns(50);
      opens[0]?.();
      await firstRun;
      await turns(50);
      const held = await app.listHeld();
      const id = held.items[0]?.executionId ?? "";
      expect(id).not.toBe("");
      await app.liftHold({ executionId: id });
      await until(async () => {
        await clock.advance(SWEEP_EVERY);
        const expectedOpens = isBookedFirst ? 1 : 2;
        return opens.length >= expectedOpens && failedPays >= 2;
      }, "second hold while booking runs");
      await turns(50);
      opens[1]?.();
      await sweeps(clock, 6);
      await turns(50);
      expect((await app.listHeld()).items).toHaveLength(1);
      unlock();
      await app.cancel(T);
      await sweeps(clock, 6);
      // #1852: when the first pass's booking returned normally, its late write is stored and it does not run again.
      expect(opens).toHaveLength(isBookedFirst ? 1 : 2);
      expect(ran.at(-1)).toBe("undone first");
    });
});
