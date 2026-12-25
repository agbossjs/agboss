/**
 * #1621 — a tool of an agent paid, and a later step with an undo was given that payment again: the payment is the agent's, so it is
 * never refunded for the later step. When the agent paused after the call, nothing says any more that it paid: a person is asked.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionStatus, HoldReason } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { answerOf, execute } from "../helpers/flow.js";
import {
  AgentPaidApplication,
  AgentPaidStart,
  AskingTool,
  done,
  PaidDto,
  PayingAgent,
  PayingTool,
} from "./fixtures/agent-paid.workflow.js";

const test = testWith(AgentPaidApplication);
const order = { orderId: "o7" };

beforeEach(() => {
  done.length = 0;
});

describe("an agent's tool paid, a later step got the payment again, all fails", () => {
  test("the agent did not pause: the payment stands, nobody is asked", async ({
    app,
    mockModel,
  }) => {
    mockModel(PayingAgent).thenReturn(
      callTool(PayingTool, order),
      replyWith(PaidDto, { status: "paid" }),
    );

    await expect(execute(app, AgentPaidStart, { text: "pay" })).rejects.toThrow("sold out");

    expect(done).toEqual(["charge"]);
    expect((await app.listHeld()).items).toEqual([]);
  });

  test("the agent paused after the payment and was resumed on the same instance: no refund, a person is asked, the agent named", async ({
    app,
    mockModel,
  }) => {
    mockModel(PayingAgent).thenReturn(
      callTool(PayingTool, order),
      callTool(AskingTool, order),
      replyWith(PaidDto, { status: "paid" }),
    );
    const paused = await execute(app, AgentPaidStart, { text: "pay" });
    expect(paused.status).toBe(ExecutionStatus.Paused);

    await app.resume(answerOf(paused, { approved: true })).catch(() => undefined);

    expect(done).toEqual(["charge"]);
    expect((await app.listHeld()).items).toMatchObject([
      {
        reason: HoldReason.EffectOutcomeUnknown,
        unknownEffects: [
          {
            name: "paid-again-action",
            mixed: { otherSteps: [{ name: "charge", step: "paying-agent", visitNumber: 1 }] },
          },
        ],
      },
    ]);
  });
});
