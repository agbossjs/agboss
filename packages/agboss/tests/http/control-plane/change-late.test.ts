/**
 * #1626 (review r3: G2) against real applications: an answer and a cancel run the workflow inside the call, so an error can
 * come after the change was made. It is told as a change that may have run and audited as `failed`, never as a refusal; a
 * second try, which changes nothing, is a refusal.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { Application } from "../../../src/application/application.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { ExternalTask } from "../../../src/channels/pause-targets.js";
import { Channel } from "../../../src/components/decorators.js";
import { Action } from "../../../src/flow/decorators/action.js";
import { WorkflowFinish } from "../../../src/flow/decorators/workflow-finish.js";
import { WorkflowStart } from "../../../src/flow/decorators/workflow-start.js";
import { Workflow } from "../../../src/flow/decorators/workflow.js";
import { controlPlaneHttpListener } from "../../../src/http/control-plane/listener.js";
import { Ttl } from "../../../src/index.js";
import { PausedExecutionRepository } from "../../../src/infrastructure/paused-execution.repository.js";
import { PauseRespondent } from "../../../src/pause/respondent.js";
import { callTool, testWith } from "../../../src/testing/index.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import {
  ExpiryDecisionDto,
  ExpiryDoneDto,
  ExpiryOrderDto,
} from "../../flow/fixtures/expiry.fixture.js";
import { onStart } from "../../flow/fixtures/paths.js";
import { UndoDesk } from "../../flow/runtime/fixtures/undo.workflow.js";
import {
  AskGuestTool,
  GuestAgent,
  UnwindGuestWorkflowStart,
  UnwindPauseApplication,
} from "../../flow/runtime/fixtures/unwind-pause.workflow.js";
import { execute } from "../../helpers/flow.js";
import { auditsKept, kept, KeptLogger, listening } from "./application-fixture.js";
import { bearerAuthenticator, post, TOKENS } from "./listener-fixture.js";

const sent: string[] = [];
const paid: string[] = [];

@ExternalTask({
  name: "late-external-task",
  description: "Approves an order",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Delegate,
  timeout: hours(24),
})
class LateTask {}

@Channel({ name: "late-channel", description: "Asks", target: LateTask, ttl: days(1) })
class LateChannel {
  send(ask: { readonly pauseId: string }) {
    sent.push(ask.pauseId);
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({ name: "late-workflow-start", description: "An order", input: ExpiryOrderDto })
class LateStart {}

@WorkflowFinish({ name: "late-workflow-finish", description: "Done", output: ExpiryDoneDto })
class LateFinish {}

@Action({
  timeout: seconds(30),
  name: "pay-action",
  description: "Pays, then fails",
  effect: "at-least-once",
  reason: "the test counts the payments",
  input: { order: ExpiryOrderDto, decision: ExpiryDecisionDto },
  output: ExpiryDoneDto,
})
class PayAction {
  execute({ order }: { order: ExpiryOrderDto }): Promise<ExpiryDoneDto> {
    paid.push(order.orderId);
    return Promise.reject(new Error("the receipt could not be read"));
  }
}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "late-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.None,
  flow: [onStart(LateStart).toExternalTask(LateTask).toAction(PayAction).toFinish(LateFinish)],
})
class LateWorkflow {}

@Application({
  name: "late-application",
  version: "1.0.0",
  workflows: [LateWorkflow],
  providers: [LateChannel, KeptLogger],
  budgets: TEST_BUDGETS,
})
class LateApplication {}

beforeEach(() => {
  kept.length = 0;
  sent.length = 0;
  paid.length = 0;
});

describe("#1626 G2: an error after the change", () => {
  const late = testWith(LateApplication, { allowNetwork: ["127.0.0.1"] });
  late(
    "an answer that was taken and paid for may have run; the same again is refused",
    async ({ app }) => {
      await execute(app, LateStart, { orderId: "o-1" }, { threadId: "t-late" });
      const [pauseId = ""] = sent;
      const served = await listening(
        controlPlaneHttpListener(app as never, { authenticator: bearerAuthenticator() }),
      );
      try {
        const answer = (decision: unknown) =>
          post(served, `/control/v1/pauses/${pauseId}/answer`, TOKENS.operator, { decision });
        // a decision that is not valid is known to change nothing
        expect((await answer({ approved: "?" })).body.error).toEqual({
          code: "control.request-invalid",
          message: "the request is not valid",
        });
        const first = await answer({ approved: true });
        expect([first.status, first.body.error]).toEqual([
          500,
          {
            code: "step.action",
            message:
              "the change failed after it was asked: it may have been made, in whole or in part",
            mayHaveRun: true,
          },
        ]);
        expect(paid).toEqual(["o-1"]);
        const pause = await app
          .resolve(PausedExecutionRepository)
          .findByTenantIdAndPauseId("default", pauseId);
        expect(pause?.status).toBe("taken");
        const again = await answer({ approved: true });
        expect([again.status, again.body.error]).toEqual([
          409,
          { code: "pause.closed", message: "the application refused the request" },
        ]);
        await vi.waitFor(() => {
          expect(auditsKept()).toHaveLength(6);
        });
        const outcomes = auditsKept().filter((entry) => entry?.phase === "outcome");
        expect(
          outcomes.map((entry) => [entry?.outcome, entry?.errorCode, entry?.mayHaveRun]),
        ).toEqual([
          ["refused", "control.request-invalid", undefined],
          ["failed", "step.action", true],
          ["refused", "pause.closed", undefined],
        ]);
      } finally {
        await served.stop();
      }
    },
  );

  const unwind = testWith(UnwindPauseApplication, { allowNetwork: ["127.0.0.1"] });
  unwind(
    "a cancel that ended the thread, one undo failed, may have run",
    async ({ app, mockModel, mockService }) => {
      const desk = mockService(UndoDesk);
      desk.reserve.mockImplementation((kind: string) => Promise.resolve(`${kind}-1`));
      desk.release.mockRejectedValue(new Error("room desk down"));
      mockModel(GuestAgent).thenReturn(callTool(AskGuestTool, { guest: "ada" }));
      await execute(app, UnwindGuestWorkflowStart, { guest: "ada" }, { threadId: "t-1" });
      const served = await listening(
        controlPlaneHttpListener(app as never, { authenticator: bearerAuthenticator() }),
      );
      try {
        const cancel = await post(served, "/control/v1/threads/t-1/cancel", TOKENS.operator, {
          anyOwner: true,
        });
        expect(cancel).toMatchObject({
          status: 500,
          body: { error: { code: "execution.compensation-failed", mayHaveRun: true } },
        });
      } finally {
        await served.stop();
      }
    },
  );
});
