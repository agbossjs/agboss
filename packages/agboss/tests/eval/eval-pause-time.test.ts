/**
 * #886: a case scripts what a pause does besides being answered — a deadline that passes (`passTime`:
 * `onExpired` decides, or the step fails with `StepError.PauseExpired`), a reassignment — on a business
 * clock of the attempt's own, with no real waiting; `given.now` starts that clock.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExecutionStatus } from "../../src/app/types.js";
import { Application } from "../../src/application/application.js";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { PauseExpiration } from "../../src/channels/pause-expiration.js";
import { Channel, ExternalTask } from "../../src/index.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import {
  EvalSuite,
  answerPause,
  evalCase,
  passTime,
  reassignPause,
  turn,
} from "../../src/eval/index.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { days, hours, minutes, seconds, Ttl } from "../../src/units/index.js";
import {
  ExpiryApplication,
  ExpiryDecisionDto,
  ExpiryOrderDto,
  ExpiryWorkflowFinish,
  OwnerExternalTask,
  OwnerWorkflowStart,
  RecordExpiryAction,
  expiry,
  resetExpiry,
} from "../flow/fixtures/expiry.fixture.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAction, toExternalTask } from "../flow/fixtures/paths.js";

@EvalSuite({
  name: "owner-time-eval-suite",
  description: "An owner's question, 10 minutes",
  start: OwnerWorkflowStart,
  cases: [
    evalCase({
      name: "answered-in-time",
      given: { now: "2026-03-02T09:00:00Z" },
      input: { orderId: "o-1" },
      pauses: [passTime("5m"), answerPause(OwnerExternalTask, { approved: true })],
    }),
    evalCase({
      name: "expires-unhandled",
      input: { orderId: "o-2" },
      pauses: [passTime("11m")],
    }),
    evalCase({
      name: "expires-and-the-handler-decides",
      input: { orderId: "o-3" },
      pauses: [passTime(minutes(11))],
    }),
    evalCase({
      name: "no-deadline-passed",
      input: { orderId: "o-4" },
      pauses: [passTime("1m")],
      expectedStatus: ExecutionStatus.Paused,
    }),
  ],
})
class OwnerTimeEvalSuite {}

/** An owner's question a reassignment may move: two hours. */
@ExternalTask({
  name: "movable-external-task",
  description: "An owner's question that may be moved",
  input: ExpiryOrderDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: hours(2),
})
class MovableExternalTask {
  permitReassign(): boolean {
    return true;
  }
}

@Channel({
  name: "movable-channel",
  description: "Waits for the owner",
  target: MovableExternalTask,
  ttl: days(1),
})
class MovableChannel {
  send(): Promise<ChannelOutcome<MovableExternalTask>> {
    return Promise.resolve(ChannelOutcome.awaitReply());
  }
}

@WorkflowStart({ name: "movable-workflow-start", description: "An order", input: ExpiryOrderDto })
class MovableWorkflowStart {}

@Workflow({
  defaults: { actions: { timeout: seconds(30) } },
  name: "movable-workflow",
  version: "1.0.0",
  historyTtl: Ttl.Forever,
  flow: [
    onStart(MovableWorkflowStart)
      .toExternalTask(MovableExternalTask)
      .toAction(RecordExpiryAction)
      .toFinish(ExpiryWorkflowFinish),
  ],
})
class MovableWorkflow {}

@Application({
  name: "movable-application",
  version: "1.0.0",
  workflows: [MovableWorkflow],
  budgets: TEST_BUDGETS,
  providers: [MovableChannel],
})
class MovableApplication {}

@EvalSuite({
  name: "movable-eval-suite",
  description: "A question reassigned",
  start: MovableWorkflowStart,
  cases: [
    evalCase({
      name: "reassigned-then-answered",
      input: { orderId: "m-1" },
      pauses: [
        reassignPause(MovableExternalTask, { assignees: ["on-duty-2"], reason: "shift change" }),
        answerPause(MovableExternalTask, { approved: true }),
      ],
    }),
    evalCase({
      name: "reassigned-with-a-new-deadline-that-passes",
      input: { orderId: "m-2" },
      pauses: [
        reassignPause(MovableExternalTask, { assignees: ["on-duty-3"], timeout: hours(1) }),
        passTime("90m"),
      ],
    }),
  ],
})
class MovableEvalSuite {}

let environment: TestEnvironment | undefined;

beforeEach(resetExpiry);
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

describe("#886: pause scenarios beyond an answer", () => {
  it("a deadline passes with no real waiting: the run follows the path the workflow declares", async () => {
    const env = await TestEnvironment.of(ExpiryApplication);
    environment = env;
    const built = await env.newApp();
    const started = Date.now();
    // the third case's handler decides the order goes on
    expiry.ownerBehavior = (ask) =>
      ask.input.orderId === "o-3"
        ? PauseExpiration.decide({ approved: false })
        : PauseExpiration.fail();

    const report = await runSuiteOn(built, OwnerTimeEvalSuite, { runs: 1 });

    const run = (name: string) => report.cases.find((one) => one.name === name)?.runResults[0];
    expect(run("answered-in-time")).toMatchObject({
      passed: true,
      finish: "expiry-workflow-finish",
    });
    expect(run("expires-unhandled")).toMatchObject({
      passed: false,
      error: { code: "step.pause-expired" },
    });
    expect(run("expires-and-the-handler-decides")).toMatchObject({
      passed: true,
      finish: "expiry-workflow-finish",
    });
    // a minute passed no deadline: the execution is still paused, as the case expects
    expect(run("no-deadline-passed")).toMatchObject({ passed: true });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("a pause is reassigned, then answered; or reassigned with a deadline that passes", async () => {
    const env = await TestEnvironment.of(MovableApplication);
    environment = env;
    const built = await env.newApp();

    const report = await runSuiteOn(built, MovableEvalSuite, { runs: 1 });

    const run = (name: string) => report.cases.find((one) => one.name === name)?.runResults[0];
    expect(run("reassigned-then-answered")).toMatchObject({ passed: true });
    expect(run("reassigned-with-a-new-deadline-that-passes")).toMatchObject({
      passed: false,
      error: { code: "step.pause-expired" },
    });
  });
});
