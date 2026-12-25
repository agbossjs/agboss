/**
 * #1621 — what a fork may do outside: a dry run nothing on any path, with overrides either; a live one its own steps' writes
 * on keys of its own, told to the person before the first step, with a business key the source completed answered by it. The
 * source's rows are the same after both.
 */
import { beforeEach, describe, expect } from "vitest";
import type { ForkProvenance } from "../../../src/app/fork-types.js";
import {
  callTool,
  replyWith,
  testWith,
  type WorkflowFixtures,
} from "../../../src/testing/index.js";
import { ExecutionStatus } from "../../../src/index.js";
import { execute } from "../../helpers/flow.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnswerOrderAgent,
  CARD_HOLDER,
  did,
  EMAIL,
  ForkAnswerDto,
  ForkNoteTool,
  ForkOrderApplication,
  ForkOrderStart,
  ORDER,
  PLAIN_ORDER,
  pauseIds,
  resetDid,
  rowsOf,
  spendOf,
  storeOf,
} from "./fork-order.fixture.js";

const file = sqliteFilePerTest();
const test = testWith(ForkOrderApplication, { storage: "listed" });
type Fixtures = Pick<WorkflowFixtures, "app" | "mockModel">;
const APPROVED = {
  pausePolicy: { answers: { "approve-order-external-task": { approved: true } } },
} as const;
const FROM_CHARGE = "charge-order-action";
const FROM_AGENT = "answer-order-agent";
const NOTED = "answer-order-agent.fork-note-tool";
const LIVE = {
  dryRun: false,
  acknowledgeNonIdempotentEffects: [FROM_CHARGE, NOTED],
} as const;
const NOTE = callTool(ForkNoteTool, { query: "a note" });
const answered = (text: string) => replyWith(ForkAnswerDto, { text });

beforeEach(resetDid);

/** An order charged, approved, noted and answered. */
async function finished({ app, mockModel }: Fixtures, order: object = ORDER) {
  const agent = mockModel(AnswerOrderAgent).thenReturn(NOTE, answered("source"));
  const { executionId, threadId: thread } = await execute(app, ForkOrderStart, order);
  await app.resume(
    { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
    { actor: { id: "manager" } },
  );
  return { executionId, agent, threadId: thread };
}

/** A row of `outbound_calls` without `relied_by`, which a live fork adds to when it relies on the source's completed call (J3). */
const withoutReliedBy = (row: string): string => {
  const parsed: unknown = JSON.parse(row);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return row;
  Reflect.deleteProperty(parsed, "relied_by");
  return JSON.stringify(parsed);
};

/** Every row of `before` is still there as it was: rows may only be added (plus J3 `relied_by` on `outbound_calls` and async #1664 reflection rollups). */
function expectSourceKept(
  before: Record<string, readonly string[]>,
  after: Record<string, readonly string[]>,
): void {
  for (const [table, rows] of Object.entries(before)) {
    if (table === "agboss_reflection_rollups") continue;
    const norm = table === "outbound_calls" ? withoutReliedBy : (row: string) => row;
    const left = (after[table] ?? []).map(norm);
    for (const row of rows) {
      const target = norm(row);
      const at = left.indexOf(target);
      expect(at, `${table}: ${row.slice(0, 200)}`).toBeGreaterThanOrEqual(0);
      left.splice(at, 1);
    }
  }
}

describe("#1621: a dry run of a fork", () => {
  test("does nothing outside and writes no row but its spend, on every path and with overrides", async ({
    app,
    mockModel,
  }) => {
    const { executionId, agent } = await finished({ app, mockModel });
    const before = storeOf(file.path);
    const done = { ...did };
    agent.thenReturn(NOTE, answered("a"), NOTE, answered("b"), NOTE, answered("c"));

    for (const [fromStep, overrides] of [
      ["fork-order-workflow-start", undefined],
      [FROM_CHARGE, { prompts: { "answer-order-agent": "Answer in one word." } }],
      [FROM_AGENT, { models: { "answer-order-agent": "test/other" } }],
    ] as const) {
      const forked = await app.fork({ executionId, fromStep, dryRun: APPROVED, overrides });
      expect(forked.status).toBe(ExecutionStatus.Finished);
      expect(forked.simulation?.effects.map((one) => one.seamName ?? one.component)).toContain(
        "ForkNotebook",
      );
    }

    expect(did).toEqual(done);
    const after = storeOf(file.path);
    expect(rowsOf(after)).toEqual(rowsOf(before));
    expect(spendOf(after, executionId)).toEqual(spendOf(before, executionId));
  });
});

describe("#1621: a live fork", () => {
  test("says before its first step what it can repeat; a completed business key is answered, a step's own key is not", async ({
    app,
    mockModel,
  }) => {
    const { executionId } = await finished({ app, mockModel }, PLAIN_ORDER);
    const before = storeOf(file.path);
    const told: { readonly fork: ForkProvenance; readonly labels: number }[] = [];

    const forked = await app.fork({
      ...LIVE,
      executionId,
      fromStep: FROM_CHARGE,
      onReady: (fork) => {
        told.push({ fork, labels: did.labels });
      },
    });

    expect(forked.status).toBe(ExecutionStatus.Paused);
    expect(told).toHaveLength(1);
    expect(told[0]?.labels).toBe(1);
    expect(told[0]?.fork.sourceEffects).toEqual([
      {
        step: "charge-order-action:1",
        component: "charge-order-action",
        kind: "action",
        isBeforeFork: false,
        onLiveFork: "may-repeat",
      },
      {
        step: "answer-order-agent:1",
        component: "fork-note-tool",
        kind: "tool",
        isBeforeFork: false,
        onLiveFork: "may-repeat",
      },
      {
        step: "charge-order-action:1",
        component: "payments.charge",
        kind: "outbound-call",
        isBeforeFork: false,
        onLiveFork: "replayed-under-same-key",
      },
      {
        step: "charge-order-action:1",
        component: "printer.print",
        kind: "outbound-call",
        isBeforeFork: false,
        onLiveFork: "may-repeat",
      },
    ]);
    // charged once for the order, whoever asks; the label is the step's, and the fork's step is another
    expect(did).toMatchObject({ charges: 1, labels: 2, asks: 2 });
    const after = storeOf(file.path);
    expectSourceKept(before, after);
    expect(spendOf(after, executionId)).toEqual(spendOf(before, executionId));
  });

  test("of a paused execution leaves the source's pause, checkpoint, lease and rows as they are", async ({
    app,
    mockModel,
  }) => {
    const agent = mockModel(AnswerOrderAgent).thenReturn(answered("fork"));
    const { executionId } = await execute(app, ForkOrderStart, PLAIN_ORDER);
    const before = storeOf(file.path);

    for (const surrogatePii of [true, false]) {
      const forked = await app.fork({
        dryRun: false,
        acknowledgeNonIdempotentEffects: [NOTED],
        executionId,
        surrogatePii,
        fromStep: "approve-order-external-task",
      });
      expect(forked.status).toBe(ExecutionStatus.Paused);
      expect(forked.fork.sourceEffects).toEqual([]);
    }

    expectSourceKept(before, storeOf(file.path));
    expect(new Set(pauseIds).size).toBe(3);
    // the fork's own answer moves the fork alone
    await app.resume(
      { pauseId: pauseIds[1] ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    expect(agent.requests).toHaveLength(1);
    expectSourceKept(before, storeOf(file.path));
  });

  test("stopped by the person told of it runs nothing and writes nothing", async ({
    app,
    mockModel,
  }) => {
    const { executionId } = await finished({ app, mockModel }, PLAIN_ORDER);
    const before = storeOf(file.path);
    const done = { ...did };

    await expect(
      app.fork({
        ...LIVE,
        executionId,
        fromStep: FROM_CHARGE,
        onReady: () => Promise.reject(new Error("not this one")),
      }),
    ).rejects.toThrow("not this one");

    expect(did).toEqual(done);
    expect(storeOf(file.path)).toEqual(before);
  });
});

describe("#1621 AC1: what the fork's agents remember", () => {
  test("is the source's thread before the source, under surrogates, whatever came after it", async ({
    app,
    mockModel,
  }) => {
    const first = await finished({ app, mockModel });
    const { agent, threadId } = first;
    agent.thenReturn(NOTE, answered("second answer"), NOTE, answered("third answer"));
    const second = await execute(app, ForkOrderStart, { ...ORDER, orderId: "8" }, { threadId });
    await app.resume(
      { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    await execute(app, ForkOrderStart, { ...ORDER, orderId: "9" }, { threadId });
    await app.resume(
      { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
      { actor: { id: "manager" } },
    );
    agent.thenReturn(answered("forked"));

    await app.fork({ executionId: second.executionId, fromStep: FROM_AGENT });

    const asked = JSON.stringify(agent.lastRequest);
    expect(asked).toContain("source");
    expect(asked).not.toContain("second answer");
    expect(asked).not.toContain("third answer");
    for (const raw of [EMAIL, CARD_HOLDER]) expect(asked).not.toContain(raw);
  });
});
