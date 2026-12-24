import { KeyText } from "../../../../src/dto/index.js";
import {
  Action,
  Idempotency,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../../src/index.js";
import { days, hours, seconds } from "../../../../src/units/index.js";
import { onStart } from "../../../helpers/flow.js";

/** #1625: one step that keeps something in a store: a stamp made once per order, whoever asks again. */

export class StampDto {
  @KeyText({ maxLength: 40 }) orderId!: string;
}

/** How often each order was really stamped, outside every store. */
export const stamps: string[] = [];

@Action({
  name: "stamp-order-action",
  description: "Stamps an order once",
  input: { order: StampDto },
  output: StampDto,
  timeout: seconds(10),
  effect: "idempotent",
  deps: [Idempotency],
})
export class StampOrderAction {
  constructor(private readonly idempotency: Idempotency) {}

  async execute(input: { readonly order: StampDto }): Promise<StampDto> {
    const { orderId } = input.order;
    const { result } = await this.idempotency.runOnce({
      name: "stamp",
      key: `stamp:${orderId}`,
      withoutFingerprint: true,
      ttl: hours(1),
      execute: () => {
        stamps.push(orderId);
        return { orderId };
      },
    });
    return result;
  }
}

@WorkflowStart({ name: "stamp-workflow-start", description: "An order", input: StampDto })
export class StampWorkflowStart {}

@WorkflowFinish({ name: "stamped-workflow-finish", description: "Stamped", output: StampDto })
export class StampedWorkflowFinish {}

@Workflow({
  name: "stamp-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [onStart(StampWorkflowStart).toAction(StampOrderAction).toFinish(StampedWorkflowFinish)],
})
export class StampWorkflow {}
