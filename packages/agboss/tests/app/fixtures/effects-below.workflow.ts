import { StepError } from "../../../src/core/error-families/step-errors.js";
import {
  Action,
  ChildPlacement,
  listOf,
  Ttl,
  Workflow,
  WorkflowFinish,
  WorkflowStart,
  type Tracked,
} from "../../../src/index.js";
import { Application } from "../../../src/application/application.js";
import type { Class } from "../../../src/components/injection.js";
import { days, hours, seconds } from "../../../src/units/index.js";
import { TEST_BUDGETS } from "../../flow/fixtures/budgets.js";
import { ItemDto, ItemResultDto } from "../../flow/runtime/fixtures/fan-out.workflow.js";
import { onStart, toAction, toFinish, toWorkflow } from "../../helpers/flow.js";
import { RecordingLogger } from "../../helpers/log.js";
import {
  AfterJoinAction,
  FailingSiblingAction,
  PayAction,
  PaymentDto,
  PayingWorkflow,
} from "./remote-effects.workflow.js";

/**
 * #1850 — a payment two levels or more below a join that fails: the child the join gives up launched the one that pays.
 * Whoever finishes the undo of the child must find the payment below it.
 */

/** The steps after a payment that never return by themselves, and what lets them. */
export const lingering: (() => void)[] = [];

const linger = (name: string): Promise<ItemResultDto> =>
  new Promise((resolve) => {
    lingering.push(() => {
      resolve({ name });
    });
  });

@Action({
  timeout: hours(1),
  name: "linger-action",
  description: "Works on after the payment, deaf to its signal",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { payment: PaymentDto },
  output: ItemResultDto,
})
export class LingerAction {
  execute(input: { readonly payment: Tracked<PaymentDto> }): Promise<ItemResultDto> {
    return linger(input.payment.paymentId);
  }
}

@Action({
  timeout: hours(1),
  name: "linger-after-action",
  description: "Works on after the child that paid has finished, deaf to its signal",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemResultDto },
  output: ItemResultDto,
})
export class LingerAfterAction {
  execute(input: { readonly item: Tracked<ItemResultDto> }): Promise<ItemResultDto> {
    return linger(input.item.name);
  }
}

@Action({
  timeout: hours(1),
  name: "note-payment-action",
  description: "Notes the payment",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { payment: PaymentDto },
  output: ItemResultDto,
})
class NotePaymentAction {
  execute(input: { readonly payment: Tracked<PaymentDto> }): Promise<ItemResultDto> {
    return Promise.resolve({ name: input.payment.paymentId });
  }
}

const startOf = (name: string) =>
  WorkflowStart({ name: `${name}-workflow-start`, description: "One item", input: ItemDto });
const finishOf = (name: string) =>
  WorkflowFinish({ name: `${name}-workflow-finish`, description: "Done", output: ItemResultDto });

const SHARED = {
  defaults: { models: { maxTokens: 1000 }, actions: { timeout: hours(1) } },
  version: "1.0.0",
  runTtl: days(7),
  historyTtl: Ttl.Forever,
} as const;

const HERE = { ...SHARED, placement: ChildPlacement.CurrentProcess } as const;

/** Pays, then works on, in the process of the step that launches it. */
@startOf("paid-here")
class PaidHereStart {}
@finishOf("paid-here")
class PaidHereFinish {}
@Workflow({
  ...HERE,
  name: "paid-here-workflow",
  flow: [onStart(PaidHereStart)
    .toAction(PayAction)
    .toAction(LingerAction)
    .toFinish(PaidHereFinish)],
})
class PaidHereWorkflow {}

/** Pays and finishes, in the process of the step that launches it. */
@startOf("paid-done")
class PaidDoneStart {}
@finishOf("paid-done")
class PaidDoneFinish {}
@Workflow({
  ...HERE,
  name: "paid-done-workflow",
  flow: [onStart(PaidDoneStart)
    .toAction(PayAction)
    .toAction(NotePaymentAction)
    .toFinish(PaidDoneFinish)],
})
class PaidDoneWorkflow {}

@startOf("to-queued")
class ToQueuedStart {}
@finishOf("to-queued")
class ToQueuedFinish {}
@Workflow({
  ...HERE,
  name: "to-queued-workflow",
  flow: [onStart(ToQueuedStart)
    .toWorkflow(PayingWorkflow)
    .toFinish(ToQueuedFinish)],
})
class ToQueuedWorkflow {}

@startOf("deeper")
class DeeperStart {}
@finishOf("deeper")
class DeeperFinish {}
@Workflow({
  ...HERE,
  name: "deeper-workflow",
  flow: [onStart(DeeperStart)
    .toWorkflow(ToQueuedWorkflow)
    .toFinish(DeeperFinish)],
})
class DeeperWorkflow {}

@startOf("to-here")
class ToHereStart {}
@finishOf("to-here")
class ToHereFinish {}
@Workflow({
  ...HERE,
  name: "to-here-workflow",
  flow: [onStart(ToHereStart)
    .toWorkflow(PaidHereWorkflow)
    .toFinish(ToHereFinish)],
})
class ToHereWorkflow {}

@startOf("to-done")
class ToDoneStart {}
@finishOf("to-done")
class ToDoneFinish {}
@Workflow({
  ...HERE,
  name: "to-done-workflow",
  flow: [
    onStart(ToDoneStart)
      .toWorkflow(PaidDoneWorkflow)
      .toAction(LingerAfterAction)
      .toFinish(ToDoneFinish),
  ],
})
class ToDoneWorkflow {}

@startOf("worker-to-here")
class WorkerToHereStart {}
@finishOf("worker-to-here")
class WorkerToHereFinish {}
@Workflow({
  ...SHARED,
  placement: ChildPlacement.AnyWorker,
  name: "worker-to-here-workflow",
  flow: [onStart(WorkerToHereStart)
    .toWorkflow(PaidHereWorkflow)
    .toFinish(WorkerToHereFinish)],
})
class WorkerToHereWorkflow {}

@Action({
  timeout: hours(1),
  name: "other-payment-action",
  description: "Another payment, made at once and with nothing to undo",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { item: ItemDto },
  output: PaymentDto,
})
class OtherPaymentAction {
  execute(input: { readonly item: Tracked<ItemDto> }): Promise<PaymentDto> {
    return Promise.resolve({ paymentId: `other-${input.item.name}` });
  }
}

@Action({
  timeout: hours(1),
  name: "note-payments-action",
  description: "Notes the payments",
  effect: "at-least-once",
  reason: "a test double: a repeat of its step is harmless",
  input: { payments: listOf(PaymentDto) },
  output: ItemResultDto,
})
class NotePaymentsAction {
  execute(input: {
    readonly payments: readonly Tracked<PaymentDto>[];
  }): Promise<ItemResultDto> {
    return Promise.resolve({ name: String(input.payments.length) });
  }
}

/** A queued child that pays in a branch of a join of its own. */
@startOf("worker-join")
class WorkerJoinStart {}
@finishOf("worker-join")
class WorkerJoinFinish {}
@Workflow({
  ...SHARED,
  placement: ChildPlacement.AnyWorker,
  name: "worker-join-workflow",
  flow: [
    onStart(WorkerJoinStart)
      .inParallel([toAction(PayAction), toAction(OtherPaymentAction)])
      .join()
      .toAction(NotePaymentsAction)
      .toFinish(WorkerJoinFinish),
  ],
})
class WorkerJoinWorkflow {}

/** The join of `child` and a branch that fails; the tree goes on to a finish. */
function besideOf(name: string, child: Class): { readonly start: Class; readonly workflow: Class } {
  @startOf(name)
  class Start {}
  @finishOf(name)
  class Finish {}
  @WorkflowFinish({
    name: `${name}-failed-workflow-finish`,
    description: "The item, after its join failed",
    output: ItemDto,
  })
  class Failed {}
  @Workflow({
    ...SHARED,
    name: `${name}-workflow`,
    flow: [
      onStart(Start)
        .inParallel([toWorkflow(child), toAction(FailingSiblingAction)])
        .join()
        .onError(StepError, toFinish(Failed))
        .toAction(AfterJoinAction)
        .toFinish(Finish),
    ],
  })
  class Beside {}
  return { start: Start, workflow: Beside };
}

/** A child of the root's process whose own child, queued, pays. */
export const besideQueued = besideOf("beside-queued", ToQueuedWorkflow);
/** The same one level deeper. */
export const besideDeeper = besideOf("beside-deeper", DeeperWorkflow);
/** Every child in the root's process. */
export const besideHere = besideOf("beside-here", ToHereWorkflow);
/** The same, the lower child finished: its payment moved up to the child that launched it. */
export const besideDone = besideOf("beside-done", ToDoneWorkflow);
/** A queued child whose own child paid in the worker's process. */
export const besideWorker = besideOf("beside-worker", WorkerToHereWorkflow);
/** A queued child that pays in a branch of its own join. */
export const besideBranch = besideOf("beside-branch", WorkerJoinWorkflow);

@Application({
  name: "effects-below-application",
  version: "1.0.0",
  workflows: [besideQueued, besideDeeper, besideHere, besideDone, besideWorker, besideBranch].map(
    ({ workflow }) => workflow,
  ),
  providers: [RecordingLogger],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: seconds(30) },
})
export class EffectsBelowApplication {}
