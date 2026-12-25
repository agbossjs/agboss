import {
  Observer,
  type ExecutionEndEvent,
  type ExecutionEvent,
  type ExecutionStartEvent,
  type ModelEndEvent,
} from "../../../../src/index.js";
import { Application } from "../../../../src/application/application.js";
import { TestModelProvider } from "../../../../src/testing/test-model-provider.js";
import { TEST_BUDGETS } from "../../../flow/fixtures/budgets.js";
import { ParentWorkflow, VariantWorkflow } from "./variant.application.js";

/** What an application's own observer was told: in production it would post it to a webhook, an alert, an analytics store. */
export const told: { hook: string; executionId: string; event: ExecutionEvent }[] = [];

const tell = (hook: string, event: ExecutionEvent): void => {
  told.push({ hook, executionId: event.executionId, event });
};

@Observer({ name: "webhook-observer", description: "Posts what it is told" })
export class WebhookObserver {
  onExecutionStart(event: ExecutionStartEvent): void {
    tell("start", event);
  }
  onExecutionEnd(event: ExecutionEndEvent): void {
    tell("end", event);
  }
}

/** One that asks for shadows too. */
@Observer({
  name: "comparison-observer",
  description: "Compares shadows with what they mirror",
  includeShadows: true,
})
export class ComparisonObserver {
  onExecutionStart(event: ExecutionStartEvent): void {
    tell("compared-start", event);
  }
  onModelEnd(event: ModelEndEvent): void {
    tell("compared-model", event);
  }
  onExecutionEnd(event: ExecutionEndEvent): void {
    tell("compared-end", event);
  }
}

@Application({
  name: "variant-application",
  modelProvider: TestModelProvider,
  version: "1.0.0",
  workflows: [VariantWorkflow, ParentWorkflow],
  observers: [WebhookObserver, ComparisonObserver],
  budgets: TEST_BUDGETS,
})
export class ObservedVariantApplication {}
