import {
  Action,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { days, hours } from "../../../src/units/index.js";
import { ItemDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart } from "../../helpers/flow.js";

/** #1850 — a step that fails in its first run and succeeds in the next one, on whatever instance; nothing to undo. */
export const failedOnce = { runs: 0 };

@Action({
  name: "read-once-action",
  description: "Fails the first time",
  timeout: hours(1),
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemDto,
})
export class ReadOnceAction {
  execute(input: { readonly item: Tracked<ItemDto> }): ItemDto {
    failedOnce.runs += 1;
    if (failedOnce.runs === 1) throw new Error("the first read failed");
    return { name: input.item.name, delay: 0, outcome: "ok" };
  }
}

@WorkflowStart({ name: "failed-once-workflow-start", description: "One item", input: ItemDto })
export class FailedOnceStart {}
@WorkflowFinish({ name: "failed-once-workflow-finish", description: "Read", output: ItemDto })
export class FailedOnceFinish {}

@Workflow({
  defaults: { models: { maxTokens: 1000 } },
  name: "failed-once-workflow",
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
  flow: [
    onStart(FailedOnceStart)
      .toAction(ReadOnceAction)
      .toFinish(FailedOnceFinish),
  ],
})
export class FailedOnceWorkflow {}
