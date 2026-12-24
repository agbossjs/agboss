import { AsyncLocalStorage } from "node:async_hooks";
import { currentDryRunScope } from "../../../src/app/dry-run-scope.js";
import {
  Action,
  ChildPlacement,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { onStart, toWorkflow } from "../../helpers/flow.js";
import { Mailer, OrderDto, ReceiptDto } from "./dry-run.workflow.js";

/**
 * #1865 — workflows whose child runs on any worker, or in a process of its own, and one whose child launches such a child itself:
 * the last child mails the customer. `sent` says in which context each of its steps ran.
 */

/** What the caller of a run stores for its own call: a step on a worker must not see it. */
export const request = new AsyncLocalStorage<string>();

export const sent = {
  steps: [] as { readonly isDryRun: boolean; readonly request: string | undefined }[],
  /** While set, the step of a dry run waits for it. */
  dryRunGate: undefined as Promise<void> | undefined,
};

@Action({
  name: "child-mail-action",
  description: "Mails the customer: a repeat is accepted",
  effect: "at-least-once",
  reason: "a second mail is harmless",
  timeout: hours(1),
  input: { order: OrderDto },
  output: ReceiptDto,
  deps: [Mailer],
})
export class ChildMailAction {
  constructor(private readonly mailer: Mailer) {}

  async execute(input: { readonly order: Tracked<OrderDto> }): Promise<ReceiptDto> {
    const isDryRun = currentDryRunScope() !== undefined;
    sent.steps.push({ isDryRun, request: request.getStore() });
    if (isDryRun) await sent.dryRunGate;
    this.mailer.send();
    return { receiptId: `live-${input.order.orderId}`, amount: 1 };
  }
}

@WorkflowStart({ name: "mail-workflow-start", description: "An order to mail", input: OrderDto })
export class MailWorkflowStart {}
@WorkflowFinish({ name: "mail-workflow-finish", description: "Mailed", output: ReceiptDto })
export class MailWorkflowFinish {}
@Workflow({
  placement: ChildPlacement.AnyWorker,
  name: "mail-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(MailWorkflowStart)
    .toAction(ChildMailAction)
    .toFinish(MailWorkflowFinish)],
})
export class MailWorkflow {}

@WorkflowStart({ name: "forked-workflow-start", description: "An order to mail", input: OrderDto })
export class ForkedWorkflowStart {}
@WorkflowFinish({ name: "forked-workflow-finish", description: "Mailed", output: ReceiptDto })
export class ForkedWorkflowFinish {}
@Workflow({
  placement: ChildPlacement.IsolatedWorker,
  name: "forked-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ForkedWorkflowStart)
    .toAction(ChildMailAction)
    .toFinish(ForkedWorkflowFinish)],
})
export class ForkedWorkflow {}

@WorkflowStart({ name: "parent-workflow-start", description: "An order", input: OrderDto })
export class ParentWorkflowStart {}
@WorkflowFinish({ name: "parent-workflow-finish", description: "Done", output: ReceiptDto })
export class ParentWorkflowFinish {}
@Workflow({
  placement: ChildPlacement.AnyWorker,
  name: "parent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ParentWorkflowStart)
    .toWorkflow(MailWorkflow)
    .toFinish(ParentWorkflowFinish)],
})
export class ParentWorkflow {}

@WorkflowStart({ name: "forking-workflow-start", description: "An order", input: OrderDto })
export class ForkingWorkflowStart {}
@WorkflowFinish({ name: "forking-workflow-finish", description: "Done", output: ReceiptDto })
export class ForkingWorkflowFinish {}
@Workflow({
  name: "forking-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(ForkingWorkflowStart)
    .toWorkflow(ForkedWorkflow)
    .toFinish(ForkingWorkflowFinish)],
})
export class ForkingWorkflow {}

@WorkflowStart({ name: "grandparent-workflow-start", description: "An order", input: OrderDto })
export class GrandparentWorkflowStart {}
@WorkflowFinish({ name: "grandparent-workflow-finish", description: "Done", output: ReceiptDto })
export class GrandparentWorkflowFinish {}
@Workflow({
  name: "grandparent-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(GrandparentWorkflowStart)
    .toWorkflow(ParentWorkflow)
    .toFinish(GrandparentWorkflowFinish)],
})
export class GrandparentWorkflow {}

@Application({
  name: "dry-run-children-application",
  version: "1.0.0",
  workflows: [GrandparentWorkflow, ParentWorkflow, MailWorkflow, ForkingWorkflow, ForkedWorkflow],
  budgets: TEST_BUDGETS,
  isolatedWorker: { entry: import.meta.url },
})
export class DryRunChildrenApplication {}
