/**
 * #1763: an agent that pays with a tool, under a policy whose detector fails on the payment's answer; its failure would pay
 * again, by a backup action or by an agent that tries again.
 */
import {
  Action,
  Agent,
  inline,
  Observer,
  PiiAction,
  PiiPolicy,
  Tool,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type PiiMatch,
  type PiiPolicyHandler,
} from "../../src/index.js";
import { PiiError } from "../../src/core/error-families/limit-errors.js";
import { Application } from "../../src/application/application.js";
import type { ToolEndEvent } from "../../src/core/observability.js";
import type { ToolAnswerWithheldEvent } from "../../src/flow/observers/audit-log.js";
import { Text, WorkflowFinishTextDto, WorkflowStartTextDto } from "../../src/dto/index.js";
import { TestModelProvider } from "../../src/testing/test-model-provider.js";
import { days, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { onStart, toAction, toAgent } from "../helpers/flow.js";
import { RecordingLogger } from "../helpers/log.js";

/** What is in the payment's answer, and must be nowhere. */
export const PAYER = "alice-payer@example.com";

/** What was paid, what the detector was asked, and how it fails on a payment's answer. */
export const paid = {
  by: [] as string[],
  asked: [] as string[],
  /** `throws` on the payment's answer and on the text that says it was withheld: nobody may ask about that one. */
  fails: "throws" as "throws" | "hangs" | "on-the-amount" | "on-all-from-then-on",
  ends: [] as ToolEndEvent[],
  withheld: [] as ToolAnswerWithheldEvent[],
  reset(): void {
    for (const list of [this.by, this.asked, this.ends, this.withheld]) list.length = 0;
    this.fails = "throws";
  },
};

@PiiPolicy({ name: "failing-pii-policy", action: PiiAction.mask(), timeout: seconds(3) })
export class FailingPiiPolicy implements PiiPolicyHandler {
  findMatches(text: string): Promise<readonly PiiMatch[]> {
    paid.asked.push(text);
    if (paid.fails === "on-all-from-then-on" && paid.by.length > 0) throw new Error("it is down");
    const failsOn = paid.fails === "on-the-amount" ? ["seven"] : [PAYER, "HAS run"];
    if (!failsOn.some((part) => text.includes(part))) return Promise.resolve([]);
    if (paid.fails === "hangs") return new Promise(() => undefined);
    throw new Error(`cannot read ${text}`);
  }
}

export class PaymentDto {
  @Text({ prompt: "the amount" })
  amount!: string;
}

export class ReceiptDto {
  @Text()
  receipt!: string;
}

@Tool({
  name: "pay-tool",
  description: "Pays",
  effect: "at-least-once",
  reason: "a repeat pays again: what the tests look for",
  input: PaymentDto,
  output: ReceiptDto,
})
export class PayTool {
  execute(): Promise<ReceiptDto> {
    paid.by.push("tool");
    return Promise.resolve({ receipt: `paid by ${PAYER}` });
  }
}

@Agent({
  name: "paying-agent",
  description: "Pays an order",
  prompt: inline("Pay the order."),
  model: "test/paying",
  tools: [PayTool],
})
export class PayingAgent {}

/** The retry of the first: the same tool, asked again when the first agent's step failed. */
@Agent({
  name: "second-paying-agent",
  description: "Pays an order again",
  prompt: inline("Pay the order."),
  model: "test/second",
  tools: [PayTool],
})
export class SecondPayingAgent {}

@Action({
  name: "backup-pay-action",
  description: "Pays elsewhere",
  effect: "at-least-once",
  reason: "a repeat pays again: what the tests look for",
  input: { message: WorkflowStartTextDto },
  output: WorkflowFinishTextDto,
})
export class BackupPayAction {
  execute(): Promise<WorkflowFinishTextDto> {
    paid.by.push("backup");
    return Promise.resolve({ text: "paid elsewhere" });
  }
}

const startOf = (name: string): new () => object => {
  @WorkflowStart({
    name: `${name}-workflow-start`,
    description: "An order",
    input: WorkflowStartTextDto,
  })
  class Start {}
  return Start;
};
const finishOf = (name: string): new () => object => {
  @WorkflowFinish({
    name: `${name}-workflow-finish`,
    description: "Done",
    output: WorkflowFinishTextDto,
  })
  class Finish {}
  return Finish;
};
const settings = {
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  defaults: {
    actions: { timeout: seconds(30) },
    models: { maxTokens: 1000, temperature: 0 },
    tools: { maxToolCalls: 3 },
  },
} as const;

export const BackedStart = startOf("backed");
const BackedFinish = finishOf("backed");

@Workflow({
  ...settings,
  name: "backed-workflow",
  flow: [
    onStart(BackedStart)
      .toAgent(PayingAgent)
      .onError(Error, toAction(BackupPayAction).toFinish(BackedFinish))
      .toFinish(BackedFinish),
  ],
})
export class BackedWorkflow {}

export const AgainStart = startOf("again");
const AgainFinish = finishOf("again");

@Workflow({
  ...settings,
  name: "again-workflow",
  flow: [
    onStart(AgainStart)
      .toAgent(PayingAgent)
      .onError(PiiError.DetectionFailed, toAgent(SecondPayingAgent).toFinish(AgainFinish))
      .toFinish(AgainFinish),
  ],
})
export class AgainWorkflow {}

/** Keeps what every observer of the application is handed. */
@Observer()
export class PaymentObserver {
  onToolEnd(event: ToolEndEvent): void {
    paid.ends.push(event);
  }
  onToolAnswerWithheld(event: ToolAnswerWithheldEvent): void {
    paid.withheld.push(event);
  }
}

@Application({
  name: "failing-detector-application",
  version: "1.0.0",
  modelProvider: TestModelProvider,
  workflows: [BackedWorkflow, AgainWorkflow],
  piiPolicies: [FailingPiiPolicy],
  observers: [PaymentObserver],
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: days(7) },
})
export class FailingDetectorApplication {}
