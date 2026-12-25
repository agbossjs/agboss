/**
 * #1621 AC2 — the source's own answers in a fork: a call with the very same input is answered from the record, another
 * runs (replay-then-live) or ends the fork (frozen). A field a policy tokenized is the same value in the kept input as in
 * the scope the fork starts with; a frozen fork reaches no network.
 */
import { beforeEach, describe, expect } from "vitest";
import { SimulationError } from "../../../src/core/error-families/simulation-errors.js";
import { ExecutionHistoryRepository, ExecutionStatus } from "../../../src/index.js";
import {
  callTool,
  replyWith,
  testWith,
  type WorkflowFixtures,
} from "../../../src/testing/index.js";
import { execute } from "../../helpers/flow.js";
import { expireHistory } from "./fork-loop-run.js";
import { sqliteFilePerTest } from "../../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  AnswerOrderAgent,
  did,
  ForkAnswerDto,
  ForkOrderApplication,
  ForkOrderStart,
  ForkPolicyTool,
  ForkPriceTool,
  ORDER,
  pauseIds,
  resetDid,
} from "./fork-order.fixture.js";

sqliteFilePerTest();
const test = testWith(ForkOrderApplication, { storage: "listed" });
const APPROVED = {
  pausePolicy: { answers: { "approve-order-external-task": { approved: true } } },
} as const;
const FROM = { fromStep: "charge-order-action", dryRun: APPROVED } as const;
const answered = (text: string) => replyWith(ForkAnswerDto, { text });
const price = (query: string) => callTool(ForkPriceTool, { query });
const policy = (query: string) => callTool(ForkPolicyTool, { query });

beforeEach(resetDid);

async function ran({ app, mockModel }: Pick<WorkflowFixtures, "app" | "mockModel">) {
  const agent = mockModel(AnswerOrderAgent).thenReturn(
    price("mug"),
    policy("returns"),
    answered("source"),
  );
  const { executionId } = await execute(app, ForkOrderStart, ORDER);
  await app.resume(
    { pauseId: pauseIds.at(-1) ?? "", decision: { approved: true } },
    { actor: { id: "manager" } },
  );
  return { executionId, agent };
}

describe("#1621 AC2: the source's own answers", () => {
  for (const boundaryMode of ["replay-then-live", "frozen"] as const)
    test(`answer the same calls, the action with a tokenized field too: ${boundaryMode}`, async ({
      app,
      mockModel,
    }) => {
      const { executionId, agent } = await ran({ app, mockModel });
      const done = { ...did };
      agent.thenReturn(price("mug"), policy("returns"), answered("fork"));

      const forked = await app.fork({ ...FROM, executionId, boundaryMode });

      expect(forked.status).toBe(ExecutionStatus.Finished);
      expect(forked.fork).toMatchObject({ boundaryMode, replay: { hits: 3, misses: 0 } });
      expect(did).toEqual(done);
      const asked = JSON.stringify(agent.lastRequest);
      expect(asked).toContain("policy 1: returns");
      expect(asked).toContain("11");
      expect(asked).toContain("charge-1");
    });

  test("say nothing of another input: it runs, and is counted", async ({ app, mockModel }) => {
    const { executionId, agent } = await ran({ app, mockModel });
    agent.thenReturn(price("mug"), policy("warranty"), answered("fork"));

    const forked = await app.fork({ ...FROM, executionId, boundaryMode: "replay-then-live" });

    // the tool and the search inside it
    expect(forked.fork.replay).toEqual({ hits: 2, misses: 2 });
    expect(did).toMatchObject({ prices: 1, searches: 2 });
    expect(JSON.stringify(agent.lastRequest)).toContain("policy 2: warranty");
  });

  test("end a frozen fork that asks for another, by the name of the call", async ({
    app,
    mockModel,
  }) => {
    const { executionId, agent } = await ran({ app, mockModel });
    agent.thenReturn(policy("warranty"));

    const refused: unknown = await app
      .fork({ ...FROM, executionId, boundaryMode: "frozen" })
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(SimulationError.Refused);
    expect(String(refused)).toContain('tool "fork-policy-tool"');
    expect(did.searches).toBe(1);
  });

  test("of a record without its actions' inputs (0.1.3) answer no action: it runs, or ends a frozen fork", async ({
    app,
    mockModel,
  }) => {
    const { executionId, agent } = await ran({ app, mockModel });
    const kept = await app
      .resolve(ExecutionHistoryRepository)
      .findByTenantIdAndExecutionId("default", executionId);
    if (kept === undefined) throw new Error("no record");
    const { actionCalls: _none, ...legacy } = kept;
    await expireHistory(app);
    agent.thenReturn(answered("fork"));

    const forked = await app.fork({
      ...FROM,
      executionId,
      records: [legacy],
      boundaryMode: "replay-then-live",
    });

    expect(forked.fork.replay?.misses).toBeGreaterThan(0);
    expect(did.charges).toBe(1);
    await expect(
      app.fork({ ...FROM, executionId, records: [legacy], boundaryMode: "frozen" }),
    ).rejects.toBeInstanceOf(SimulationError.Refused);
  });
});
