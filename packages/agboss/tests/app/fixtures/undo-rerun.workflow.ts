import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  Application,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
} from "../../../src/index.js";
import type { Tracked } from "../../../src/index.js";
import { days, hours } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toFinish } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import { ConfirmBookingAction } from "./finished-undo.workflow.js";
import {
  HookedExecutionTreeRepository,
  PaidBookingAction,
  SharedCheckpointSaver,
  UndoOnceLog,
} from "./undo-once.actions.js";

/**
 * A failure whose cause is gone when it is asked again: the action fails once and succeeds after that. Its holder is lost
 * after the undo that failure began, so the next holder shows whether the failure still binds.
 */

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto });
const failedOf = (name: string) =>
  WorkflowFinish({
    name: `${name}-failed-workflow-finish`,
    description: "The item, its booking undone",
    output: ItemDto,
  });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto });
const common = {
  defaults: { actions: { timeout: hours(1) } },
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;

/** How often the action ran; it fails on the first run only. */
export const failsOnce = { runs: 0 };

@Action({
  timeout: hours(1),
  name: "fails-once-action",
  description: "Fails on its first run and succeeds on every later one",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: ItemResultDto,
})
export class FailsOnceAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<ItemResultDto> {
    failsOnce.runs += 1;
    if (failsOnce.runs === 1) return Promise.reject(new Error("failed the first time"));
    return Promise.resolve({ name: input.item.name });
  }
}

@startOf("rerun-join")
export class RerunJoinWorkflowStart {}
@finishOf("rerun-join")
export class RerunJoinWorkflowFinish {}
@failedOf("rerun-join")
export class RerunJoinFailedWorkflowFinish {}

/** A branch fails beside a booking. */
@Workflow({
  ...common,
  name: "rerun-join-workflow",
  flow: [
    onStart(RerunJoinWorkflowStart)
      .inParallel([toAction(PaidBookingAction), toAction(FailsOnceAction)])
      .join()
      .onError(StepError, toFinish(RerunJoinFailedWorkflowFinish))
      .toAction(ConfirmBookingAction)
      .toFinish(RerunJoinWorkflowFinish),
  ],
})
export class RerunJoinWorkflow {}

@startOf("rerun-booking")
export class RerunBookingWorkflowStart {}
@WorkflowFinish({
  name: "rerun-booking-workflow-finish",
  description: "The item, booked",
  output: ItemDto,
})
export class RerunBookingWorkflowFinish {}

/** Books and finishes: its booking moves up to its parent, open. */
@Workflow({
  ...common,
  name: "rerun-booking-workflow",
  flow: [
    onStart(RerunBookingWorkflowStart)
      .toAction(PaidBookingAction)
      .toAction(ConfirmBookingAction)
      .toFinish(RerunBookingWorkflowFinish),
  ],
})
export class RerunBookingWorkflow {}

@startOf("rerun-step")
export class RerunStepWorkflowStart {}
@finishOf("rerun-step")
export class RerunStepWorkflowFinish {}
@failedOf("rerun-step")
export class RerunStepFailedWorkflowFinish {}

/** A plain step fails after a child that booked. */
@Workflow({
  ...common,
  name: "rerun-step-workflow",
  flow: [
    onStart(RerunStepWorkflowStart)
      .toWorkflow(RerunBookingWorkflow)
      .toAction(FailsOnceAction)
      .onError(StepError, toFinish(RerunStepFailedWorkflowFinish))
      .toFinish(RerunStepWorkflowFinish),
  ],
})
export class RerunStepWorkflow {}

@Application({
  name: "undo-rerun-application",
  version: "1.0.0",
  workflows: [RerunJoinWorkflow, RerunBookingWorkflow, RerunStepWorkflow],
  observers: [UndoOnceLog],
  providers: [RecordingLogger, SharedCheckpointSaver, HookedExecutionTreeRepository],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: hours(1) },
})
export class UndoRerunApplication {}
