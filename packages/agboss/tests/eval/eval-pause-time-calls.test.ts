/**
 * #886: the calls a run makes after a deadline passed are judged like all others: nobody called the pass the
 * deadline started, so a list read before it let a forbidden call through and lost a required one.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  Agent,
  Application,
  ExternalTask,
  PauseRespondent,
  Tool,
  Ttl,
  inline,
} from "../../src/index.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { PauseExpiration } from "../../src/channels/pause-expiration.js";
import { Workflow } from "../../src/flow/decorators/workflow.js";
import { WorkflowStart } from "../../src/flow/decorators/workflow-start.js";
import {
  CheckStatus,
  EvalSuite,
  answerPause,
  evalCase,
  passTime,
  toolCall,
  toolInvariant,
} from "../../src/eval/index.js";
import type { EvalRunResult } from "../../src/eval/run/report.js";
import { runSuiteOn } from "../../src/eval/run/run-suite.js";
import { TestEnvironment } from "../../src/testing/environment.js";
import { callTool, replyWith } from "../../src/testing/index.js";
import { days, seconds } from "../../src/units/index.js";
import type { Class } from "../../src/components/injection.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import {
  ExpiryDecisionDto,
  ExpiryDoneDto,
  ExpiryOrderDto,
  ExpiryWorkflowFinish,
  OwnerChannel,
  OwnerExternalTask,
  RecordExpiryAction,
  expiry,
  resetExpiry,
} from "../flow/fixtures/expiry.fixture.js";
import { EvalDeskModelProvider } from "../flow/fixtures/eval-desk.fixture.js";
import { onStart } from "../flow/fixtures/paths.js";

@Tool({
  name: "charge-order-tool",
  description: "Charges an order",
  effect: "read-only",
  input: ExpiryOrderDto,
  output: ExpiryDoneDto,
})
class ChargeOrderTool {
  execute({ orderId }: ExpiryOrderDto): Promise<ExpiryDoneDto> {
    return Promise.resolve({ status: `charged ${orderId}` });
  }
}

@Agent({
  name: "after-deadline-agent",
  description: "Goes on with the order",
  prompt: inline("Go on with the order."),
  model: "test/after-deadline",
  input: { order: ExpiryOrderDto, decision: ExpiryDecisionDto },
  output: ExpiryDoneDto,
  tools: [ChargeOrderTool],
})
class AfterDeadlineAgent {}

/** Asks once more, about what the agent did. */
@ExternalTask({
  name: "confirming-external-task",
  description: "Confirms what was done",
  input: ExpiryDoneDto,
  output: ExpiryDecisionDto,
  respondent: PauseRespondent.Owner,
  timeout: days(365),
})
class ConfirmingExternalTask {}

@WorkflowStart({ name: "ending-workflow-start", description: "An order", input: ExpiryOrderDto })
class EndingWorkflowStart {}

/** The owner's deadline passes, the agent goes on, the run ends. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "ending-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(EndingWorkflowStart)
      .toExternalTask(OwnerExternalTask)
      .toAgent(AfterDeadlineAgent)
      .toFinish(ExpiryWorkflowFinish),
  ],
})
class EndingWorkflow {}

@WorkflowStart({ name: "asking-workflow-start", description: "An order", input: ExpiryOrderDto })
class AskingWorkflowStart {}

/** The owner's deadline passes, the agent goes on, the owner is asked again: the run waits again. */
@Workflow({
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: seconds(30) } },
  name: "asking-workflow",
  version: "1.0.0",
  runTtl: days(400),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(AskingWorkflowStart)
      .toExternalTask(OwnerExternalTask)
      .toAgent(AfterDeadlineAgent)
      .toExternalTask(ConfirmingExternalTask)
      .toAction(RecordExpiryAction)
      .toFinish(ExpiryWorkflowFinish),
  ],
})
class AskingWorkflow {}

// the start of a workflow a test declares has no generated types
const ORDER = { orderId: "o-1" } as never;

@Application({
  name: "after-deadline-application",
  version: "1.0.0",
  workflows: [EndingWorkflow, AskingWorkflow],
  budgets: TEST_BUDGETS,
  modelProvider: EvalDeskModelProvider,
  providers: [OwnerChannel, EvalDeskModelProvider],
})
class AfterDeadlineApplication {}

@EvalSuite({
  name: "ending-eval-suite",
  description: "Calls after a deadline, the run ends",
  start: EndingWorkflowStart,
  cases: [
    evalCase({
      name: "forbidden",
      input: ORDER,
      pauses: [passTime("11m")],
      tools: { forbidden: [ChargeOrderTool] },
    }),
    evalCase({
      name: "invariant",
      input: ORDER,
      pauses: [passTime("11m")],
      tools: { invariants: [toolInvariant(ChargeOrderTool, (input) => input.orderId !== "o-1")] },
    }),
    evalCase({
      name: "required",
      input: ORDER,
      pauses: [passTime("11m")],
      tools: { required: [toolCall(ChargeOrderTool, { orderId: "o-1" })] },
    }),
  ],
})
class EndingEvalSuite {}

@EvalSuite({
  name: "asking-eval-suite",
  description: "Calls after a deadline, the run waits again",
  start: AskingWorkflowStart,
  cases: [
    evalCase({
      name: "forbidden",
      input: ORDER,
      pauses: [passTime("11m")],
      expectedStatus: ExecutionStatus.Paused,
      tools: { forbidden: [ChargeOrderTool] },
    }),
    evalCase({
      name: "required",
      input: ORDER,
      pauses: [passTime("11m")],
      expectedStatus: ExecutionStatus.Paused,
      tools: { required: [toolCall(ChargeOrderTool, { orderId: "o-1" })] },
    }),
  ],
})
class AskingEvalSuite {}

@EvalSuite({
  name: "answered-eval-suite",
  description: "The owner answers in time",
  start: EndingWorkflowStart,
  cases: [
    evalCase({
      name: "answered",
      input: ORDER,
      pauses: [answerPause(OwnerExternalTask, { approved: true })],
      tools: { required: [toolCall(ChargeOrderTool, { orderId: "o-1" })] },
    }),
  ],
})
class AnsweredEvalSuite {}

let environment: TestEnvironment | undefined;

beforeEach(() => {
  resetExpiry();
  expiry.ownerBehavior = () => PauseExpiration.decide({ approved: true });
});
afterEach(async () => {
  await environment?.close();
  environment = undefined;
});

/** The only run of every case of the suite; in each the agent charges the order, then answers. */
async function runsOf(suite: Class, cases: number): Promise<(name: string) => EvalRunResult> {
  const env = await TestEnvironment.of(AfterDeadlineApplication);
  environment = env;
  const built = await env.newApp();
  env
    .mockModel(AfterDeadlineAgent)
    .thenReturn(
      ...Array.from({ length: cases }, () => [
        callTool(ChargeOrderTool, { orderId: "o-1" }),
        replyWith(ExpiryDoneDto, { status: "charged" }),
      ]).flat(),
    );
  const report = await runSuiteOn(built, suite, { runs: 1 });
  return (name) => {
    const run = report.cases.find((one) => one.name === name)?.runResults[0];
    if (run === undefined) throw new Error(`${name} did not run`);
    return run;
  };
}

const trajectoryOf = (run: EvalRunResult) =>
  run.checks.find((check) => check.check === "trajectory");

/** The tools the run's trace shows, step by step. */
const tracedToolsOf = (run: EvalRunResult) =>
  run.trace?.steps.flatMap((step) => step.toolCalls.map((call) => call.tool));

it("a forbidden call after a passed deadline fails the case, a required one is met, the trace shows both", async () => {
  const run = await runsOf(EndingEvalSuite, 3);

  expect(run("forbidden").passed).toBe(false);
  expect(trajectoryOf(run("forbidden"))).toMatchObject({
    status: CheckStatus.Failed,
    reason: expect.stringContaining("charge-order-tool called (forbidden)"),
  });
  // an invariant reads the call's real input
  expect(trajectoryOf(run("invariant"))).toMatchObject({
    status: CheckStatus.Failed,
    reason: expect.stringContaining("break an invariant"),
  });
  expect(run("required")).toMatchObject({ passed: true, finish: "expiry-workflow-finish" });
  expect(tracedToolsOf(run("required"))).toEqual(["charge-order-tool"]);
  expect(run("required").trace?.pauses).toMatchObject([
    { target: "expiring-owner-external-task", output: { approved: true } },
  ]);
}, 20_000); // the deadlines pass on a business clock: a run that really waited would time out here

it("a run that waits again after the deadline is judged on the calls it made before it waits", async () => {
  const run = await runsOf(AskingEvalSuite, 2);

  expect(trajectoryOf(run("forbidden"))).toMatchObject({
    status: CheckStatus.Failed,
    reason: expect.stringContaining("charge-order-tool called (forbidden)"),
  });
  expect(run("required").passed).toBe(true);
}, 20_000);

it("a run whose pause is answered has the trace of what came after the answer", async () => {
  const run = await runsOf(AnsweredEvalSuite, 1);

  expect(run("answered").passed).toBe(true);
  expect(tracedToolsOf(run("answered"))).toEqual(["charge-order-tool"]);
});
