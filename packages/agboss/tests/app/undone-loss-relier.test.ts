import { afterEach, describe, expect, vi } from "vitest";
import {
  Application,
  ExecutionLeaseRepository,
  ExecutionTreeRepository,
  FencedEffectRepository,
  InMemoryFencedEffectRepository,
  InMemoryOutboundCallRepository,
  SqliteFencedEffectRepository,
  SqliteOutboundCallRepository,
} from "../../src/index.js";
import { EffectUndoState, undoerOf } from "../../src/infrastructure/effect-undo.js";
import { hours, seconds } from "../../src/units/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith, type TestApp } from "../../src/testing/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { sqliteTestStorage } from "../infrastructure/sqlite/fixtures/sqlite-test-storage.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  OnceStart,
  PAY_WORKFLOWS,
  reopenShop,
  shop,
  type PayOrderDto,
} from "./fixtures/undone-effects.workflow.js";

/**
 * #1621 + #1850: when a lost step fails on retry with `IdempotencyError.EffectUndone`, read the
 * row first before raising `EffectOutcomeUnknown`:
 * - Marked undone and this execution is NOT a relier: outcome is known (`EffectUndone`), no hold.
 * - Marked undone and this execution IS listed as a relier: outcome is uncertain, hold.
 */

sqliteFilePerTest();
afterEach(() => {
  vi.restoreAllMocks();
  reopenShop();
});

@Application({
  name: "undone-loss-memory-application",
  version: "1.0.0",
  workflows: [...PAY_WORKFLOWS],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
})
class MemoryApplication {}

@Application({
  name: "undone-loss-sqlite-application",
  version: "1.0.0",
  workflows: [...PAY_WORKFLOWS],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(24) },
  storage: sqliteTestStorage(),
})
class SqliteApplication {}

function begun(app: TestApp, order: Partial<PayOrderDto>, threadId: string) {
  const run: { ended?: string } = {};
  const all = { orderId: "o7", first: "pay", second: "-", then: "ok", ...order };
  void execute(app, OnceStart, all, { threadId }).then(
    ({ status }) => {
      run.ended = status;
    },
    (error: unknown) => {
      run.ended = `threw ${String((error as { code?: string }).code)}`;
    },
  );
  return run;
}

async function until(clock: VirtualClock, is: () => boolean): Promise<void> {
  for (let tries = 0; tries < 200 && !is(); tries += 1) {
    await clock.advance(seconds(1));
    for (let turn = 0; turn < 20 && !is(); turn += 1) await new Promise(setImmediate);
  }
  if (!is()) throw new Error("it never came");
}

async function stop(app: TestApp, clock: VirtualClock): Promise<void> {
  const closed = app.close({ timeout: seconds(2) });
  await clock.advance(seconds(2));
  await closed;
}

const refused = (): readonly string[] =>
  shop.refused.filter((one) => !one.endsWith(" execution.lease-lost"));

interface RawDbStore {
  readonly database?: {
    readonly outboundCalls?: Map<string, Record<string, unknown>>;
    readonly fencedEffectResults?: Map<string, Record<string, unknown>>;
  };
  readonly connection?: {
    readonly database: {
      prepare: (sql: string) => { run: (...params: unknown[]) => unknown };
    };
  };
}

function forceBegunOnRelied(db: RawDbStore, kind: "pay" | "write"): void {
  const by = undoerOf(`forced:${kind}`);
  if (db.database !== undefined) {
    const map = kind === "pay" ? db.database.outboundCalls : db.database.fencedEffectResults;
    for (const [k, row] of map?.entries() ?? []) {
      if (row.reliedBy !== undefined) {
        map?.set(k, { ...row, undoState: EffectUndoState.Begun, undoBegunBy: by });
      }
    }
    return;
  }
  const table = kind === "pay" ? "outbound_calls" : "fenced_effect_business_results";
  db.connection?.database
    .prepare(`UPDATE ${table} SET undo_state = ?, undo_begun_by = ? WHERE relied_by IS NOT NULL`)
    .run(EffectUndoState.Begun, by);
}

/**
 * Forces a row that is BOTH marked `Begun` AND lists `execution-2` as a relier: simulates a race
 * where `execution-2` was recorded as relying before the row transitioned to `Begun` (or an
 * undo mark written on a row `execution-2` already relied on).
 */
function markBegunWhileReliedOn(
  store: { readonly prototype: object },
  kind: "pay" | "write",
  isArmed: () => boolean,
): void {
  const proto = store.prototype as {
    relyOn: (...args: unknown[]) => Promise<unknown>;
  };
  const realRely = proto.relyOn;
  let injected = false;
  vi.spyOn(proto, "relyOn").mockImplementation(async function (this: unknown, ...args) {
    const answer = await realRely.apply(this, args);
    if (!isArmed() || injected) return answer;
    injected = true;
    forceBegunOnRelied(this as RawDbStore, kind);
    return new Promise<never>(() => undefined);
  });
}

describe.each([
  [
    "in memory",
    MemoryApplication,
    { pay: InMemoryOutboundCallRepository, write: InMemoryFencedEffectRepository },
  ],
  [
    "SQLite",
    SqliteApplication,
    { pay: SqliteOutboundCallRepository, write: SqliteFencedEffectRepository },
  ],
] as const)("undone effect with a lost step (%s)", (_label, App, stores) => {
  const pair = testWith(App, { instances: 2, storage: "listed" });

  for (const word of ["pay", "write"] as const) {
    pair(
      `${word}: marked Begun while this execution IS written down as relier -> held`,
      async ({ apps, clock }) => {
        const [first, second] = apps;
        if (first === undefined || second === undefined) throw new Error("two instances");
        await Promise.all([first.ready(), second.ready()]);
        const a = begun(first, { first: word, then: "waits" }, "t-a");
        await until(clock, () => shop.waiting.size === 1);
        let armed = true;
        markBegunWhileReliedOn(stores[word], word, () => armed);
        begun(second, { first: word }, "t-b");
        await until(clock, () => shop.given.length === 1);
        await new Promise(setImmediate);
        armed = false;
        await stop(second, clock);
        await until(clock, () => refused().length > 0);
        shop.waiting.get("execution-1")?.();
        await until(clock, () => a.ended !== undefined);

        const held = (await first.listHeld()).items.filter(({ threadId }) => threadId === "t-b");
        expect(held).toMatchObject([{ reason: "effect-outcome-unknown" }]);
        void first.resolve(ExecutionLeaseRepository);
        void first.resolve(ExecutionTreeRepository);
        void first.resolve(FencedEffectRepository);
      },
    );
  }
});
