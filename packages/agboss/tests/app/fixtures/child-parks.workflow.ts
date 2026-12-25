import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  ChildPlacement,
  Ttl,
  type Tracked,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { SlowBranchAction } from "./remote-effects-lost.workflow.js";
import { AfterJoinAction, PayAction, ReportPaymentAction } from "./remote-effects.workflow.js";

/**
 * #1850 — a queued child that pays, with an `.onError` of its own that goes another way, launched by a parent directly, beside
 * a branch, or two levels down: what it does when its worker is lost in the payment and the second run of it fails.
 */

/** The items whose payment the child gave up, by its own `.onError`. */
export const excused: string[] = [];

@Action({
  timeout: hours(1),
  name: "excuse-action",
  description: "Goes another way after a payment that failed",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
class ExcuseAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    excused.push(input.item.name);
    return Promise.resolve({ name: `excused ${input.item.name}` });
  }
}

type Flow = (start: Class, finish: Class) => unknown[];

/** One workflow of the file, with its start. */
function workflowOf(name: string, flow: Flow, placement?: ChildPlacement) {
  @WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto })
  class PartWorkflowStart {}
  @WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto })
  class PartWorkflowFinish {}
  @Workflow({
    defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
    ...(placement === undefined ? {} : { placement }),
    name: `${name}-workflow`,
    version: "1.0.0",
    runTtl: days(7),
    historyTtl: Ttl.Forever,
    flow: flow(PartWorkflowStart, PartWorkflowFinish) as never,
  })
  class PartWorkflow {}
  return { start: PartWorkflowStart, flow: PartWorkflow };
}

/** Pays; a payment that fails is reported by another way. */
const paying: Flow = (start, finish) => {
  const excusing = toAction(ExcuseAction);
  return [
    onStart(start)
      .toAction(PayAction)
      .onError(StepError, excusing.toFinish(finish))
      .toAction(ReportPaymentAction)
      .toFinish(finish),
  ];
};
function launching(child: Class): Flow {
  return (start, finish) => {
    const begun = onStart(start);
    const launched = begun.toWorkflow(child);
    return [launched.toFinish(finish)];
  };
}

const anyWorker = workflowOf("parks-any", paying, ChildPlacement.AnyWorker);
const otherWorker = workflowOf("parks-other", paying, ChildPlacement.OtherWorker);
const middle = workflowOf("parks-middle", launching(anyWorker.flow), ChildPlacement.AnyWorker);

export const parks = {
  alone: workflowOf("pays-alone", paying),
  any: workflowOf("launches-any", launching(anyWorker.flow)),
  other: workflowOf("launches-other", launching(otherWorker.flow)),
  below: workflowOf("launches-middle", launching(middle.flow)),
  beside: workflowOf("launches-beside", (start, finish) => [
    onStart(start)
      .inParallel([toWorkflow(anyWorker.flow), toAction(SlowBranchAction)])
      .join()
      .toAction(AfterJoinAction)
      .toFinish(finish),
  ]),
} as const;

@Application({
  name: "child-parks-application",
  version: "1.0.0",
  workflows: [anyWorker, otherWorker, middle, ...Object.values(parks)].map((part) => part.flow),
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: seconds(30) },
})
export class ChildParksApplication {}
