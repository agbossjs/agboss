/**
 * #1843 — a call that may have been carried out holds its execution (`onUnknown: "hold"`, the default): no side path for
 * any error, no fallback of the component and no undo pays the order again. Once the call is settled the execution goes on
 * by itself, and nothing is sent for it. The workflow decides itself only where it says so: `onUnknown: "fail"`, or a
 * route for exactly `OutboundCallError.Unreconciled`.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { ExecutionStatus, Reconciliation } from "../../src/index.js";
import { callTool, replyWith, TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import {
  again,
  AgentStart,
  bank,
  fallback,
  family,
  launch,
  opted,
  paid,
  ParentStart,
  PayerAgent,
  ran,
  receipts,
  resetBank,
  side,
  silent,
  skipping,
  slow,
  SlowPayTool,
  targeted,
  targetedLaunch,
  targetedSkip,
  UndoStart,
  UnknownCallApplication,
} from "./fixtures/unknown-call.workflow.js";

const test = testWith(UnknownCallApplication);
const atOnce = testWith(UnknownCallApplication, { concurrency: TestConcurrency.Real });
const ORDER = { text: "order 42" };
const HELD = {
  status: ExecutionStatus.Paused,
  isHeld: true,
  holdReason: "effect-outcome-unknown",
  handledErrors: [],
};
const settlement = { actor: { id: "ada" }, reason: "looked in the bank's books" };

beforeEach(resetBank);

/** The public id of the one call nobody knows the outcome of. */
async function pendingId(app: TestApp): Promise<string> {
  const { calls } = await app.pendingOutboundCallsOf({ tenantId: "default" });
  expect(calls).toHaveLength(1);
  return String(calls[0]?.idempotencyKey);
}

const lastStatus = async (app: TestApp, threadId: string) =>
  (await app.getStatusHistory(threadId)).at(-1)?.toStatus;

const holding: readonly (readonly [string, Class, readonly string[]])[] = [
  ["a side path for any error", side.start, []],
  ["a side path for the whole family of call errors", family.start, []],
  ["a component that falls back to another gateway", fallback.start, []],
  ["a component that swallows the error", silent.start, []],
  ["an undo", UndoStart, ["booked"]],
  ["a child workflow whose parent has a side path", ParentStart, []],
];

describe("#1843: a call of unknown outcome holds the execution", () => {
  for (const [what, start, before] of holding)
    test(`${what}: held, the call named, nothing else paid and nothing after it ran`, async ({
      app,
    }) => {
      const output = await execute(app, start, ORDER);

      expect(output).toMatchObject(HELD);
      expect(paid).toEqual(["primary"]);
      expect(ran).toEqual(before);
      const { items } = await app.listHeld({ tenantId: "default" });
      expect(items).toHaveLength(1);
      expect(items[0]?.unknownEffects).toEqual([
        expect.objectContaining({ name: "primary", callId: await pendingId(app) }),
      ]);
    });

  test("the same call made again in the step asks its recovery, and an answer ends the doubt", async ({
    app,
  }) => {
    bank.verdict = () => Reconciliation.completed({ id: "found-1" });

    const output = await execute(app, again.start, ORDER);

    expect(output.status).toBe(ExecutionStatus.Finished);
    expect(paid).toEqual(["primary"]);
    expect(receipts).toEqual([{ id: "found-1" }]);
  });
});

describe("#1843: a tool that gives up while its call is out", () => {
  for (const isDeaf of [false, true])
    test(`its send ${isDeaf ? "is deaf to the abort" : "rejects on the abort"}: held, the model is not asked again`, async ({
      app,
      clock,
      mockModel,
    }) => {
      slow.isDeaf = isDeaf;
      const script = mockModel(PayerAgent);
      script.respondWith(() =>
        script.requests.length === 1
          ? callTool(SlowPayTool, { text: "42" })
          : replyWith("paid elsewhere"),
      );
      const run = execute(app, AgentStart, ORDER);
      await vi.waitFor(() => {
        expect(paid).toEqual(["slow"]);
      });
      // past the tool's time, and past the call's own: its lease stays open for the send until then
      await clock.advance(seconds(3));
      await clock.advance(seconds(20));

      expect(await run).toMatchObject(HELD);
      expect(script.requests).toHaveLength(1);

      // the answer comes at last: the call ended, and the execution goes on by itself
      if (!isDeaf) return;
      slow.answer.resolve({ id: "slow-1" });
      for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);
      expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
      expect(paid).toEqual(["slow"]);
    });
});

describe("#1843: a branch of a launch", () => {
  const items = (...texts: readonly string[]) => texts.map((text) => ({ text }));

  test("held past its launch's side path for any error, and past a skip() of any error", async ({
    app,
  }) => {
    for (const { start } of [launch, skipping]) {
      resetBank();
      expect(await execute(app, start, items("order", "order"))).toMatchObject(HELD);
      expect(ran).toEqual([]);
      expect(paid).not.toContain("backup");
    }
  });

  // both branches are out at once: one after the other, the slow one would end by its own timeout before the other began
  atOnce(
    "cut off by a sibling that failed, its send under way: held, the call named",
    async ({ app }) => {
      const output = await execute(app, launch.start, items("slow", "broken"));

      expect(output).toMatchObject(HELD);
      expect(paid).toEqual(["slow"]);
      const { items: held } = await app.listHeld({ tenantId: "default" });
      expect(held[0]?.unknownEffects).toEqual([
        expect.objectContaining({ name: "slow", callId: await pendingId(app) }),
      ]);
    },
  );

  test("a route of the join for exactly this error takes it", async ({ app }) => {
    const output = await execute(app, targetedLaunch.start, items("order"));

    expect(output.status).toBe(ExecutionStatus.Finished);
    expect(paid).toEqual(["primary", "backup"]);
  });

  test("a skip() of exactly this error drops the branch", async ({ app }) => {
    const output = await execute(app, targetedSkip.start, items("order"));

    expect(output.status).toBe(ExecutionStatus.Finished);
    expect({ paid, ran }).toEqual({ paid: ["primary"], ran: ["next"] });
  });
});

describe("#1843: the workflow decides itself where it says so", () => {
  for (const [what, start] of [
    ["onUnknown: fail", opted.start],
    ["a route for OutboundCallError.Unreconciled itself", targeted.start],
  ] as const)
    test(`${what}: the side path runs, nothing is held`, async ({ app }) => {
      const output = await execute(app, start, ORDER);

      expect(output.status).toBe(ExecutionStatus.Finished);
      expect(paid).toEqual(["primary", "backup"]);
      expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
    });
});

describe("#1843: a settled call lets the held execution go on", () => {
  test("executed, with its result: the step reads it, nothing is sent or asked", async ({
    app,
    clock,
  }) => {
    const held = await execute(app, side.start, ORDER);
    // an operator speaks once the call's own time is over
    await clock.advance(seconds(6));

    await app.settleOutboundCall({
      ...settlement,
      id: await pendingId(app),
      outcome: "executed",
      result: { id: "ch-7" },
    });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect(await lastStatus(app, held.threadId)).toBe("finished");
    expect(receipts).toEqual([{ id: "ch-7" }]);
    expect({ paid, ran, asked: bank.asked }).toEqual({
      paid: ["primary"],
      ran: ["next"],
      asked: 0,
    });
    expect((await app.listHeld({ tenantId: "default" })).items).toEqual([]);
  });

  test("not executed: the step fails with it, and now the side path is free to pay", async ({
    app,
    clock,
  }) => {
    const held = await execute(app, side.start, ORDER);
    // an operator speaks once the call's own time is over
    await clock.advance(seconds(6));

    await app.settleOutboundCall({
      ...settlement,
      id: await pendingId(app),
      outcome: "not-executed",
    });
    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect(await lastStatus(app, held.threadId)).toBe("finished");
    expect(paid).toEqual(["primary", "backup"]);
    expect(ran).toEqual([]);
  });

  test("a hold whose call is still pending stands, however long the workers look at it", async ({
    app,
    clock,
  }) => {
    await execute(app, side.start, ORDER);

    for (let sweep = 0; sweep < 4; sweep += 1) await clock.advance(SWEEP_EVERY);

    expect((await app.listHeld({ tenantId: "default" })).items).toHaveLength(1);
    expect(paid).toEqual(["primary"]);
  });
});
