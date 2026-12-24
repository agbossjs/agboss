/**
 * #1763 — a completed payment whose sealed row no key opens is a hold (ADR-0040), never a failure of the step that met
 * it: no side path, no fallback of the component, no tool error the model reads, no failed undo, no failed child and no
 * skipped branch — each of them would pay the order again. The key restored and the hold lifted, the payment is
 * replayed from its row and the execution goes on.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { CompensationStatus, ExecutionStatus, InterruptMode } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { holdErrorOf } from "../../src/app/hold-reason.js";
import { ExecutionHistoryRepository } from "../../src/infrastructure/execution-history.repository.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AgentStart,
  booking,
  BranchStart,
  PayerAgent,
  PayOrderTool,
  PayQuietlyTool,
  ParentStart,
  SeedStart,
  SideStart,
  SkippedStart,
  UndoStart,
  UnsealedCallApplication,
  fallback,
  paid,
  ran,
  rethrow,
  silent,
} from "./fixtures/unsealed-call.workflow.js";

const file = sqliteFilePerTest();
const test = testWith(UnsealedCallApplication, { storage: "listed" });

afterEach(() => {
  paid.length = 0;
  ran.length = 0;
  resetLogged();
  booking.during = undefined;
});

/** The sealed texts of the stored calls changed in place, as `from` → `to`. */
function changeCalls(from: string, to: string): void {
  const database = new DatabaseSync(file.path);
  try {
    database.prepare("UPDATE outbound_calls SET record = replace(record, ?, ?)").run(from, to);
  } finally {
    database.close();
  }
}
/** An envelope's text begins, as it stands escaped in the row's JSON record. */
const ENVELOPE = String.raw`\"d\":\"`;
const LOST = `${ENVELOPE}AAAA`;

/** The order paid, then its key lost: the sealed row no longer opens (its ciphertext is damaged in place). */
async function keyLost(app: TestApp): Promise<void> {
  await execute(app, SeedStart, { text: "order 42" });
  expect(paid).toEqual(["primary"]);
  changeCalls(ENVELOPE, LOST);
}

/** The steps a tree's kept record lists as not undone. */
async function leftUndoneOf(app: TestApp, executionId: string): Promise<readonly string[]> {
  const kept = await app
    .resolve(ExecutionHistoryRepository)
    .findByTenantIdAndExecutionId("default", executionId);
  return (kept?.compensations ?? [])
    .filter((undo) => undo.status === CompensationStatus.Failed)
    .map((undo) => undo.compensated.nodeId);
}

const HELD = {
  status: ExecutionStatus.Paused,
  isHeld: true,
  holdReason: "checkpoint-unreadable",
  handledErrors: [],
};

const steps: readonly (readonly [string, Class, readonly string[]])[] = [
  ["a side path for any error", SideStart, []],
  ["a component that falls back to another gateway", fallback.start, []],
  ["a component that rethrows its own error", rethrow.start, []],
  ["a component that swallows the error", silent.start, []],
  ["an undo", UndoStart, ["booked"]],
  ["a child workflow whose parent has a side path", ParentStart, []],
];

describe("#1763: a payment no key opens holds the execution", () => {
  for (const [what, start, before] of steps)
    test(`${what}: held, nothing paid, nothing after it ran`, async ({ app }) => {
      await keyLost(app);

      const output = await execute(app, start, { text: "order 42" });

      expect(output).toMatchObject(HELD);
      expect(paid).toEqual(["primary"]);
      expect(ran).toEqual(before);
    });

  test("a parallel branch: held, the join's side path not taken and its sibling not undone", async ({
    app,
  }) => {
    await keyLost(app);

    const output = await execute(app, BranchStart, { text: "order 42" });

    expect(output).toMatchObject({ ...HELD, compensations: [] });
    expect(paid).toEqual(["primary"]);
    expect(ran).not.toContain("next");
  });

  test("a branch its launch may skip: held, never skipped", async ({ app }) => {
    await keyLost(app);

    const output = await execute(app, SkippedStart, { text: "order 42" });

    expect(output).toMatchObject(HELD);
    expect(paid).toEqual(["primary"]);
  });

  for (const tool of [PayOrderTool, PayQuietlyTool])
    test(`an agent's ${tool.name}: held, the model is not asked again`, async ({
      app,
      mockModel,
    }) => {
      const script = mockModel(PayerAgent);
      script.respondWith(() =>
        script.requests.length === 1 ? callTool(tool, { text: "42" }) : replyWith("paid"),
      );
      await keyLost(app);

      const output = await execute(app, AgentStart, { text: "order 42" });

      expect(output).toMatchObject(HELD);
      expect(script.requests).toHaveLength(1);
      expect(paid).toEqual(["primary"]);
    });

  for (const [what, start] of [
    ["a step", fallback.start],
    ["a child", ParentStart],
    ["a branch", BranchStart],
    ["an undo", UndoStart],
  ] as const)
    test(`${what}: the key restored and the hold lifted, the payment is replayed and never sent again`, async ({
      app,
      clock,
    }) => {
      await keyLost(app);
      const held = await execute(app, start, { text: "order 42" });
      expect(held).toMatchObject(HELD);
      changeCalls(LOST, ENVELOPE);

      const lifted = await app.liftHold({ executionId: held.executionId });
      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

      expect(lifted).toMatchObject({ matched: 1, changed: 1 });
      const history = await app.getStatusHistory(held.threadId);
      expect(history.at(-1)?.toStatus).toBe(start === UndoStart ? "failed" : "finished");
      expect(paid).toEqual(["primary"]);
      expect(ran.filter((step) => step === "refunded")).toHaveLength(start === UndoStart ? 1 : 0);
    });

  for (const [what, change] of [
    [
      "a sealed text cut in the middle",
      "json_set(record, '$.result', substr(json_extract(record, '$.result'), 1, 40))",
    ],
    ["a row that is no JSON", "substr(record, 1, length(record) - 3)"],
    ["a row that is empty", "''"],
    ["a row that is no record", "'7'"],
    [
      "a payment stored before there was a key",
      `json_set(record, '$.result', '{"id":"primary-1"}')`,
    ],
  ] as const)
    test(`${what}: held, nothing paid again`, async ({ app }) => {
      await execute(app, SeedStart, { text: "order 42" });
      const database = new DatabaseSync(file.path);
      const { changes } = database.prepare(`UPDATE outbound_calls SET record = ${change}`).run();
      database.close();
      expect(changes).toBe(1);

      const output = await execute(app, SideStart, { text: "order 42" });

      expect(output).toMatchObject(HELD);
      expect(paid).toEqual(["primary"]);
      // the way out for an operator: the row cannot be repaired, the execution is stopped with its record
      expect(await app.stop(output.threadId)).toEqual({ state: "stopped" });
      expect((await app.listHeld()).items).toEqual([]);
    });

  const STORED_UNSEALED = `json_set(record, '$.request', '{"id":"42"}', '$.result', '{"id":"primary-1"}')`;
  const storedUnsealed = (): void => {
    const database = new DatabaseSync(file.path);
    database.prepare(`UPDATE outbound_calls SET record = ${STORED_UNSEALED}`).run();
    database.close();
  };
  const heldTexts = (): readonly string[] =>
    logged.filter((line) => line.code === "execution.held").map((line) => line.message);

  for (const [what, start] of [
    ["a step", SideStart],
    ["an undo", UndoStart],
  ] as const) {
    test(`${what} that meets a call stored unsealed: the log tells to look the call up and stop, not to bring a secret or lift`, async ({
      app,
    }) => {
      await execute(app, SeedStart, { text: "order 42" });
      storedUnsealed();

      const output = await execute(app, start, { text: "order 42" });

      expect(output).toMatchObject(HELD);
      expect(heldTexts()).toEqual([
        `execution ${output.executionId} is held by the framework (checkpoint-unreadable): no further step or undo runs, and what ran before stays as it is — it needs an outbound call that was stored unsealed, by 0.1.3 or before the application had a PII secret: no PII secret helps, and a lifted hold comes back; look up in the other system what the call did, then stop the execution (app.stop); when its undo had begun, its record then lists the steps left undone (compensations)`,
      ]);
    });

    test(`${what} that meets a sealed call no key opens: the log tells to fix the cause and lift`, async ({
      app,
    }) => {
      await keyLost(app);

      const output = await execute(app, start, { text: "order 42" });

      expect(output).toMatchObject(HELD);
      expect(heldTexts()).toEqual([
        `execution ${output.executionId} is held by the framework (checkpoint-unreadable): no further step or undo runs, and what ran before stays as it is — fix the cause, then lift the hold`,
      ]);
    });
  }

  for (const [what, spoil, advice] of [
    [
      "stored unsealed",
      storedUnsealed,
      "it needs an outbound call that was stored unsealed, by 0.1.3 or before the application had a PII secret: no PII secret helps, and a lifted hold comes back; look up in the other system what the call did, then stop the execution (app.stop); when its undo had begun, its record then lists the steps left undone (compensations)",
    ],
    [
      "that no key opens",
      () => {
        changeCalls(ENVELOPE, LOST);
      },
      "its undo needs a stored outbound call that cannot be read — restore the PII secret or the row and lift the hold, or stop it (app.stop), which undoes nothing more",
    ],
  ] as const)
    test(`a cancel whose undo needs a call ${what}: refused with what helps, and a stop's record lists the step left undone`, async ({
      app,
    }) => {
      await execute(app, SeedStart, { text: "order 42" });
      spoil();
      booking.during = () => app.pause("t-advice", { mode: InterruptMode.AfterStep });
      const options = { threadId: "t-advice" };
      const { executionId } = await execute(app, UndoStart, { text: "order 42" }, options);

      await expect(app.cancel("t-advice")).rejects.toMatchObject({
        code: "execution.hold-undo-blocked",
        message: `execution ${executionId} is held: ${advice}`,
      });

      expect(await app.stop("t-advice")).toEqual({ state: "stopped" });
      expect(await leftUndoneOf(app, executionId)).toEqual(["book-action"]);
    });

  test("an undo inside a failed pass that meets a call stored unsealed: a stop's record lists the step left undone", async ({
    app,
  }) => {
    await execute(app, SeedStart, { text: "order 42" });
    storedUnsealed();
    const held = await execute(app, UndoStart, { text: "order 42" });
    expect(held).toMatchObject(HELD);

    expect(await app.stop(held.threadId)).toEqual({ state: "stopped" });

    expect(await leftUndoneOf(app, held.executionId)).toEqual(["book-action"]);
  });

  test("the undo of a cancelled tree at rest: nothing paid and nothing taken for undone; with the key back it is undone once", async ({
    app,
    clock,
  }) => {
    await keyLost(app);
    booking.during = () => app.pause("t-cancel", { mode: InterruptMode.AfterStep });
    const options = { threadId: "t-cancel" };
    const paused = await execute(app, UndoStart, { text: "order 42" }, options);
    expect(paused.status).toBe(ExecutionStatus.Paused);

    await app.cancel("t-cancel").catch((error: unknown) => {
      expect(holdErrorOf(error)).toBeDefined();
    });
    expect(paid).toEqual(["primary"]);
    expect(ran).toEqual(["booked"]);

    changeCalls(LOST, ENVELOPE);
    await app.liftHold({ executionId: paused.executionId });
    for (let sweep = 0; sweep < 6; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect(ran).toEqual(["booked", "refunded"]);
    expect(paid).toEqual(["primary"]);
    const history = await app.getStatusHistory("t-cancel");
    expect(history.at(-1)?.toStatus).toBe("cancelled");
  });
});
