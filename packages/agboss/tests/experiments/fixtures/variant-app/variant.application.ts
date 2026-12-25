import { Integer, Text, WorkflowStartTextDto } from "../../../../src/dto/index.js";
import {
  Action,
  Agent,
  ApplicationContext,
  ChildPlacement,
  ExecutionContext,
  Tool,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  inline,
  Ttl,
} from "../../../../src/index.js";
import { liveSeam } from "../../../../src/app/dry-run-registry.js";
import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, hours } from "../../../../src/units/index.js";
import { OwnerToolApproval } from "../../../flow/fixtures/owner-approval.fixture.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { onStart } from "../../../helpers/flow.js";

/** The profiles each execution's action ran under (reset with `resetRan`). */
export const ran: { executionId: string; profiles: string }[] = [];

/** The write tool's calls: a dry run makes none. */
export const applied: string[] = [];

/** While on, a run under a variant's profile waits in its action until it is aborted; how many were. */
export const held = { isOn: false, waiting: 0, aborted: 0 };

/** While on, a run under a variant's profile fails in its action. */
export const broken = { isOn: false };

/** While on, the action calls a service that says nothing of its effect: a live run does, a dry run is refused it. */
export const undeclared = { isOn: false, calls: 0 };

export function resetRan(): void {
  broken.isOn = false;
  Object.assign(undeclared, { isOn: false, calls: 0 });
  Object.assign(held, { isOn: false, waiting: 0, aborted: 0 });
  ran.length = 0;
  applied.length = 0;
}

export class TaskDto extends WorkflowStartTextDto {
  @Integer({ prompt: "how many at most", min: 1 })
  limit!: number;
}

export class AnswerDto {
  @Text({ prompt: "the answer" })
  text!: string;
}

/** A write that waits for an approval. */
@Tool({
  name: "variant-apply-tool",
  description: "Applies",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  approval: OwnerToolApproval,
  input: AnswerDto,
  output: AnswerDto,
})
export class VariantApply {
  execute(input: AnswerDto): Promise<AnswerDto> {
    applied.push(input.text);
    return Promise.resolve(input);
  }
}

@Agent({
  name: "variant-agent",
  description: "Answers",
  prompt: inline("Answer."),
  tools: [VariantApply],
  model: "test/variant",
  input: { task: TaskDto },
  output: AnswerDto,
})
export class VariantAgent {}

/** Records the profiles of the application it runs in. */
@Action({
  timeout: hours(1),
  name: "variant-record-action",
  description: "Records the profiles",
  effect: "read-only",
  input: { task: TaskDto },
  deps: [ApplicationContext, ExecutionContext],
})
export class VariantRecord {
  constructor(
    private readonly application: ApplicationContext,
    private readonly execution: ExecutionContext,
  ) {}

  async execute(): Promise<void> {
    const { executionId, signal } = this.execution;
    const profiles = this.application.profiles.join(",");
    ran.push({ executionId, profiles });
    if (undeclared.isOn) {
      liveSeam("service.undeclared");
      undeclared.calls += 1;
    }
    if (broken.isOn && profiles.includes(",")) throw new Error("the variant is broken");
    if (!held.isOn || !profiles.includes(",")) return;
    held.waiting += 1;
    await new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => {
        held.aborted += 1;
        resolve();
      });
    });
  }
}

@WorkflowStart({ name: "variant-workflow-start", description: "A task", input: TaskDto })
export class VariantStart {}

@WorkflowFinish({ name: "variant-workflow-finish", description: "The answer", output: AnswerDto })
export class VariantFinish {}

@Workflow({
  name: "variant-workflow",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100, temperature: 0 }, tools: { maxToolCalls: 3 } },
  placement: ChildPlacement.AnyWorker,
  providers: [VariantRecord],
  flow: [
    onStart(VariantStart).toAgent(VariantAgent).toAction(VariantRecord).toFinish(VariantFinish),
  ],
})
export class VariantWorkflow {}

@WorkflowStart({ name: "variant-parent-workflow-start", description: "A task", input: TaskDto })
export class ParentStart {}

@WorkflowFinish({
  name: "variant-parent-workflow-finish",
  description: "The answer",
  output: AnswerDto,
})
class ParentFinish {}

/** Launches `VariantWorkflow` on whichever worker claims it. */
@Workflow({
  name: "variant-parent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: { models: { maxTokens: 100 } },
  flow: [onStart(ParentStart).toWorkflow(VariantWorkflow).toFinish(ParentFinish)],
})
export class ParentWorkflow {}

/** Its profiles are in `config/`: `economy`, `terse`, and `other-store`, which no variant may use. */
@Application({
  name: "variant-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [VariantWorkflow, ParentWorkflow],
  budgets: TEST_BUDGETS,
})
export class VariantApplication {}
