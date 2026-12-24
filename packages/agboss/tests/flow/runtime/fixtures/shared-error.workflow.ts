/**
 * #899: an action that pays and then throws whatever the test put in `shared.error` — one object for every
 * execution, as a constant error or a rejected promise a service keeps is — in a workflow of its own and as a child.
 */
import { Application } from "../../../../src/application/application.js";
import { StepError } from "../../../../src/core/error-families/step-errors.js";
import { Integer } from "../../../../src/dto/index.js";
import {
  Action,
  SpendRecorder,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../../src/index.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { days, seconds, Ttl, usd } from "../../../../src/units/index.js";
import { onStart, toFinish } from "../../../helpers/flow.js";
import { TEST_BUDGETS } from "../../fixtures/budgets.js";

export const shared: { error: Error; paid: () => Promise<void> } = {
  error: new Error("not set"),
  paid: () => Promise.resolve(),
};

export class PaymentDto {
  @Integer({ prompt: "what the action pays" })
  amount!: number;
}

@Action({
  name: "shared-pay-action",
  description: "Pays, then throws the shared error",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  timeout: seconds(30),
  input: { payment: PaymentDto },
  output: PaymentDto,
  deps: [SpendRecorder],
})
export class SharedPayAction {
  constructor(private readonly spend: SpendRecorder) {}

  async execute({ payment }: { readonly payment: Tracked<PaymentDto> }): Promise<PaymentDto> {
    this.spend.record({ service: "geocoder", cost: usd(payment.amount) });
    await shared.paid();
    throw shared.error;
  }
}

@WorkflowStart({ name: "shared-workflow-start", description: "A payment", input: PaymentDto })
export class SharedStart {}

@WorkflowStart({
  name: "shared-parent-workflow-start",
  description: "A payment",
  input: PaymentDto,
})
export class SharedParentStart {}

@WorkflowFinish({ name: "shared-workflow-finish", description: "Paid", output: PaymentDto })
class SharedFinish {}

@WorkflowFinish({
  name: "shared-failed-workflow-finish",
  description: "The payment that failed",
  output: PaymentDto,
})
class SharedFailedFinish {}

const COMMON = {
  modelProvider: TestModelProvider,
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
  },
} as const;

@Workflow({
  name: "shared-workflow",
  ...COMMON,
  flow: [onStart(SharedStart)
    .toAction(SharedPayAction)
    .toFinish(SharedFinish)],
})
class SharedWorkflow {}

@Workflow({
  name: "shared-parent-workflow",
  ...COMMON,
  flow: [
    onStart(SharedParentStart)
      .toWorkflow(SharedWorkflow)
      .onError(StepError.Child, toFinish(SharedFailedFinish))
      .toFinish(SharedFinish),
  ],
})
class SharedParentWorkflow {}

@Application({
  name: "shared-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [SharedWorkflow, SharedParentWorkflow],
  // an execution may spend 100 dollars
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(30) },
})
export class SharedApplication {}
