/**
 * #267 AC7: a decision is validated on the way in — on `app.resume` (a `ToolCallApprovalDecisionDto`,
 * `overrideInput` only with `approved: true` and a valid input of the tool), the pause staying
 * pending when it is refused. On `ChannelOutcome.decided(…)`: `tests/channels/channel-outcome.test.ts`.
 */
import { beforeEach, describe, expect } from "vitest";
import { PauseStatus, ValidationError } from "../../src/index.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import { execute } from "../helpers/flow.js";
import {
  DeskClerkAgent,
  DeskWorkflowStart,
  pauseStore,
  PausesApplication,
  RefundTool,
  resetPauses,
  seen,
} from "./fixtures/pauses.workflow.js";
import { answerFor, askFor, manager } from "./fixtures/pause-scripts.js";

const test = testWith(PausesApplication, { storage: "listed" });

beforeEach(resetPauses);

/** The desk's pause about order 7, as stored. */
const pauseOf7 = () => pauseStore().findByTenantIdAndPauseId("default", askFor("7").pauseId);

describe("#267 AC7: app.resume validates the decision before it records it", () => {
  test.for([
    ["overrideInput with approved: false", { approved: false, overrideInput: { orderId: "8" } }],
    ["overrideInput the tool does not take", { approved: true, overrideInput: { orderId: 8 } }],
    ["no approved at all", { approve: true }],
    ["a misspelt reason", { approved: true, reson: "only this once" }],
    ["a misspelt overrideInput", { approved: true, overideInput: { orderId: "8" } }],
  ] as const)(
    "%s is refused: the pause stays pending",
    async ([, decision], { app, mockModel }) => {
      mockModel(DeskClerkAgent).thenReturn(
        callTool(RefundTool, { orderId: "7" }),
        replyWith("Done."),
      );
      await execute(app, DeskWorkflowStart, { text: "refund 7" });

      const refused = app.resume(answerFor("7", decision), manager);

      await expect(refused).rejects.toBeInstanceOf(ValidationError.DtoInvalid);
      expect((await pauseOf7())?.status).toBe(PauseStatus.Pending);
      await app.resume(answerFor("7"), manager);
      expect(seen.refunds).toEqual(["7"]);
    },
  );

  test("approved with overrideInput: the tool runs with them", async ({ app, mockModel }) => {
    mockModel(DeskClerkAgent).thenReturn(
      callTool(RefundTool, { orderId: "7" }),
      replyWith("Done."),
    );
    await execute(app, DeskWorkflowStart, { text: "refund 7" });

    await app.resume(answerFor("7", { approved: true, overrideInput: { orderId: "8" } }), manager);

    expect(seen.refunds).toEqual(["8"]);
  });
});
