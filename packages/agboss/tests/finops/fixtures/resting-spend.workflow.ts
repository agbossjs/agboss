/**
 * #1872: an agent that paid inside its loop and waits for an approval — on the main path, in a child, in a child of
 * a child, in a child on any instance and beside a branch that ended —, always after a step that paid and ended.
 */
import { Application } from "../../../src/application/application.js";
import { WorkflowFinishTextDto, WorkflowStartTextDto } from "../../../src/dto/index.js";
import {
  Action,
  Agent,
  ChildPlacement,
  ExecutionContext,
  inline,
  listOf,
  SpendRecorder,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { TestModelProvider } from "../../../src/testing/test-model-provider.js";
import { days, seconds, Ttl, usd } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { OwnerToolApproval } from "../../flow/fixtures/owner-approval.fixture.js";
import { onStart, toAction, toAgent } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";

/** The approved charges at work, whether one ends its work at once, and what lets those at work end theirs. */
export const charging = { calls: 0, ends: true, finish: (): void => undefined };

const TOOL = {
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: WorkflowStartTextDto,
  output: WorkflowStartTextDto,
} as const;

/** Pays one, inside the agent's loop. */
@Tool({ name: "quote-tool", description: "Asks a paid quote", ...TOOL, deps: [SpendRecorder] })
export class QuoteTool {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(input: WorkflowStartTextDto): Promise<WorkflowStartTextDto> {
    this.spendRecorder.record({ service: "quote-api", cost: usd(1) });
    return Promise.resolve(input);
  }
}

/** Once approved it pays one, then ends or works until its execution is stopped. */
@Tool({
  name: "charge-tool",
  description: "Charges the card",
  ...TOOL,
  approval: OwnerToolApproval,
  deps: [SpendRecorder, ExecutionContext],
})
export class ChargeTool {
  constructor(
    private readonly spendRecorder: SpendRecorder,
    private readonly executionContext: ExecutionContext,
  ) {}
  execute(input: WorkflowStartTextDto): Promise<WorkflowStartTextDto> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(1) });
    charging.calls += 1;
    if (charging.ends) return Promise.resolve(input);
    const { signal } = this.executionContext;
    return new Promise((resolve, reject) => {
      charging.finish = () => {
        resolve(input);
      };
      signal.addEventListener(
        "abort",
        () => {
          reject(new Error("the charge was stopped"));
        },
        { once: true },
      );
    });
  }
}

@Agent({
  name: "cashier-agent",
  description: "Asks a quote and charges",
  prompt: inline("Do what you are asked."),
  tools: [QuoteTool, ChargeTool],
  model: "test/cashier",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class CashierAgent {}

const ACTION = {
  timeout: seconds(30),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { question: WorkflowStartTextDto },
  deps: [SpendRecorder],
} as const;

/** Pays ten and ends. */
class PaysTen {
  constructor(private readonly spendRecorder: SpendRecorder) {}
  execute(input: { readonly question: Tracked<WorkflowStartTextDto> }): Promise<{ text: string }> {
    this.spendRecorder.record({ service: "pay-api", cost: usd(10) });
    return Promise.resolve({ text: input.question.text });
  }
}

@Action({ name: "opens-action", description: "Opens", ...ACTION, output: WorkflowStartTextDto })
class OpensAction extends PaysTen {}
@Action({ name: "beside-action", description: "Beside", ...ACTION, output: WorkflowFinishTextDto })
class BesideAction extends PaysTen {}

@Action({
  name: "sums-up-action",
  timeout: seconds(30),
  description: "Merges the branches' answers",
  effect: "read-only",
  input: { answers: listOf(WorkflowFinishTextDto) },
  output: WorkflowFinishTextDto,
})
class SumsUpAction {
  execute(_input: {
    readonly answers: Tracked<readonly WorkflowFinishTextDto[]>;
  }): Promise<WorkflowFinishTextDto> {
    return Promise.resolve({ text: "merged" });
  }
}

const START = { description: "A question", input: WorkflowStartTextDto } as const;
const FINISH = { description: "The receipt", output: WorkflowFinishTextDto } as const;
const WORKFLOW = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 8 } },
} as const;

@WorkflowStart({ name: "resting-workflow-start", ...START })
export class RestingStart {}
@WorkflowFinish({ name: "resting-workflow-finish", ...FINISH })
class RestingFinish {}
@Workflow({
  name: "resting-workflow",
  ...WORKFLOW,
  flow: [onStart(RestingStart)
    .toAction(OpensAction)
    .toAgent(CashierAgent)
    .toFinish(RestingFinish)],
})
class RestingWorkflow {}

@WorkflowStart({ name: "resting-far-workflow-start", ...START })
class RestingFarStart {}
@WorkflowFinish({ name: "resting-far-workflow-finish", ...FINISH })
class RestingFarFinish {}
@Workflow({
  name: "resting-far-workflow",
  placement: ChildPlacement.AnyWorker,
  ...WORKFLOW,
  flow: [onStart(RestingFarStart)
    .toAction(OpensAction)
    .toAgent(CashierAgent)
    .toFinish(RestingFarFinish)],
})
class RestingFarWorkflow {}

@WorkflowStart({ name: "resting-middle-workflow-start", ...START })
class RestingMiddleStart {}
@WorkflowFinish({ name: "resting-middle-workflow-finish", ...FINISH })
class RestingMiddleFinish {}
@Workflow({
  name: "resting-middle-workflow",
  ...WORKFLOW,
  flow: [onStart(RestingMiddleStart)
    .toAction(OpensAction)
    .toWorkflow(RestingWorkflow)
    .toFinish(RestingMiddleFinish)],
})
class RestingMiddleWorkflow {}

@WorkflowStart({ name: "resting-child-workflow-start", ...START })
export class RestingChildStart {}
@WorkflowStart({ name: "resting-grandchild-workflow-start", ...START })
export class RestingGrandchildStart {}
@WorkflowStart({ name: "resting-far-child-workflow-start", ...START })
export class RestingFarChildStart {}
@WorkflowStart({ name: "resting-branch-workflow-start", ...START })
export class RestingBranchStart {}
@WorkflowFinish({ name: "resting-root-workflow-finish", ...FINISH })
class RestingRootFinish {}
@Workflow({
  name: "resting-root-workflow",
  ...WORKFLOW,
  flow: [
    onStart(RestingChildStart)
      .toWorkflow(RestingWorkflow)
      .toFinish(RestingRootFinish),
    onStart(RestingGrandchildStart)
      .toWorkflow(RestingMiddleWorkflow)
      .toFinish(RestingRootFinish),
    onStart(RestingFarChildStart)
      .toWorkflow(RestingFarWorkflow)
      .toFinish(RestingRootFinish),
    onStart(RestingBranchStart)
      .inParallel([toAgent(CashierAgent), toAction(BesideAction)])
      .join()
      .toAction(SumsUpAction)
      .toFinish(RestingRootFinish),
  ],
})
class RestingRootWorkflow {}

@Application({
  name: "resting-spend-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  providers: [RecordingLogger],
  workflows: [RestingWorkflow, RestingFarWorkflow, RestingMiddleWorkflow, RestingRootWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class RestingSpendApplication {}
