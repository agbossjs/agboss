import { ExecutionLeaseLostError } from "../../../app/lease-lost.js";
import { strictMatchOf, validate } from "../../../dto/schema.js";
import type { DtoClass } from "../../../dto/types.js";
import type { GraphDeps } from "../../../graph/deps.js";
import { Wrapper, type OneOfWrapper, type OutputShape } from "../../dto-wrappers.js";
import type { RuntimeNode } from "../graph-model.js";
import type { NodeRunner } from "../node-runner.js";
import { stepNodeIdOf } from "../step-frame.js";
import { passesThrough } from "../errors.js";
import { readInput, type NodeValue } from "../scope.js";
import { extractRunContext } from "../../../core/run-context.js";
import { recordingOf } from "./action-record.js";
import { reportNodeEvent } from "../../observers/execution-event.js";
import { currentFrame, runInFrame, type FrameSpec } from "../../context/frame.js";
import { assertActionLease, noteUnkeptUndoable } from "../step-entries.js";
import { dryRunStep, type DryStep } from "../../../app/dry-run-step.js";
import type { StepEffectClass } from "../../../components/step-effect.js";
import { dryActionOf } from "./dry-action.js";
import { isHandedOver } from "../../../app/handed-over.js";
import { IdempotencyError } from "../../../core/error-families/effect-errors.js";
import { OutboundCallError } from "../../../core/error-families/outbound-call-errors.js";
import { FileError, McpError } from "../../../core/error-families/remote-errors.js";
import { StepError } from "../../../core/error-families/step-errors.js";
import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { stepCoordinatesOf } from "../../../graph/step-coordinates.js";
import { timeoutOn, type Clock, type ClockTimeout } from "../../../infrastructure/clock.js";
import type { Milliseconds } from "../../../units/index.js";
import { ComponentKind } from "../records.js";

import { actionReadingOf } from "../../../pii/action-reading.js";
import { withModelReading } from "../../../pii/model-boundary.js";
/** What an action is: `execute(input)` (`implements ActionHandler<Self>`). */
export interface ActionInstance {
  execute(input: Readonly<Record<string, unknown>>): unknown;
  simulate?(input: Readonly<Record<string, unknown>>): unknown;
}

const isAction = (value: unknown): value is ActionInstance =>
  typeof value === "object" &&
  value !== null &&
  "execute" in value &&
  typeof value.execute === "function";

/**
 * A `oneOf` value is of the one class whose strict schema accepts it (assembly guarantees at most one: `[dto.ambiguous-one-of]`, #1288).
 */
function variantOf(
  node: string,
  oneOf: OneOfWrapper,
  value: unknown,
): { dto: DtoClass; value: unknown } {
  const dto = strictMatchOf(oneOf.variants, value);
  if (dto === undefined || !oneOf.variants.includes(dto)) {
    const classes = oneOf.variants.map((variant) => variant.name).join(", ");
    throw new ExecutionError.OutputInvalid({
      message: `${node} has output oneOf(${classes}) — return a value of exactly one of them`,
    });
  }
  return { dto, value: validate(dto, value) };
}

/** An action's result checked against its `output`, as the value its edge writes. */
export function checkedActionValue(node: string, output: OutputShape, result: unknown): NodeValue {
  if (typeof output === "function") return { value: validate(output, result) };
  if (output.kind === Wrapper.OneOf) {
    const { dto, value } = variantOf(node, output, result);
    return { value, variant: dto.name };
  }
  if (!Array.isArray(result))
    throw new ExecutionError.OutputInvalid({
      message: `${node} has a list output — return an array`,
    });
  const { element } = output;
  const items = (result as readonly unknown[]).map((item) => {
    if (typeof element === "function") return validate(element, item);
    const { dto, value } = variantOf(node, element, item);
    return { variant: dto.name, value };
  });
  return { value: items };
}

/**
 * The action's `execute`, sync or async: its result as a promise, a sync throw a rejection. It runs
 * in a frame of its own whose `executionContext.signal` is the execution's cancel, the lease's loss
 * and — with a `timeout` — the timeout, so `execute` can stop (#1318e). Past the timeout (on the
 * application's clock) the step fails and that frame is closed: the orphaned `execute` may still
 * finish its own work, but any read of the framework's context through it — `Idempotency`,
 * the fence — is refused. The failure is always `StepError.ActionOutcomeUnknown`: the action's
 * effect may have happened, nothing retries or undoes it; a retry is the flow's explicit `.onError`
 * choice, safe for what went through `Idempotency`. Without a timeout it waits as long as the
 * action does.
 */
async function executed(
  run: () => unknown,
  node: string,
  timeout: Milliseconds | undefined,
  clock: Clock | undefined,
): Promise<unknown> {
  const expired =
    timeout === undefined || clock === undefined
      ? undefined
      : timeoutOn(clock, timeout, () => outcomeUnknown(node, timeout));
  try {
    return await inStepFrame(expired, () => raced(run, expired));
  } finally {
    expired?.release();
  }
}

/** `run`'s result against the timeout: it rejects with the timeout's error the moment it fires. */
function raced(run: () => unknown, expired: ClockTimeout | undefined): Promise<unknown> {
  const result = Promise.resolve().then(run);
  if (expired === undefined) return result;
  const late = new Promise<never>((_resolve, reject) => {
    expired.signal.addEventListener("abort", () => {
      reject(expired.signal.reason as Error);
    });
  });
  return Promise.race([result, late]);
}

/**
 * `work` in a frame of the step whose `executionContext.signal` also aborts at the timeout and when
 * the lease is lost; closed when `work` settles — at the timeout too, so the orphaned `execute`
 * finds it closed.
 */
function inStepFrame(
  expired: ClockTimeout | undefined,
  work: () => Promise<unknown>,
): Promise<unknown> {
  const parent = currentFrame();
  if (parent === undefined) return work();
  const signals = [parent.execution.signal, parent.execution.lease?.signal, expired?.signal];
  const signal = AbortSignal.any(signals.filter((one) => one !== undefined));
  const spec: FrameSpec = {
    execution: Object.freeze({ ...parent.execution, signal }),
    step: parent.step,
    ...(parent.handledError === undefined ? {} : { handledError: parent.handledError }),
    services: parent.services,
    trace: parent.trace,
  };
  return runInFrame(spec, work);
}

/** The failure of an action (or of an automatic undo) past its timeout: its effect may have happened. */
export const outcomeUnknown = (
  action: string,
  timeout: Milliseconds,
): StepError.ActionOutcomeUnknown =>
  new StepError.ActionOutcomeUnknown({
    ...stepCoordinatesOf(action, ComponentKind.Action),
    action,
    timeout,
    message: `Action "${action}" ran past its timeout of ${String(timeout)} ms: its effect may have happened — it is not retried or undone`,
  });

/**
 * What an action's code may throw that is no failure of its step (S22, #1325b): a limit, a cancel
 * (a fenced write after the tree's cancel too) or a pause (`passesThrough`), a hand-over, a failed
 * automatic undo, and a step failure that already names its step.
 */
const isNoStepFailure = (error: unknown): boolean =>
  passesThrough(error) ||
  isHandedOver(error) ||
  error instanceof ExecutionError.CompensationFailed ||
  error instanceof StepError ||
  isPreFoldFamily(error);

/** The families that passed an action unwrapped before #1325b folded the rest: their errors say what they are. */
const isPreFoldFamily = (error: unknown): boolean =>
  error instanceof IdempotencyError ||
  error instanceof OutboundCallError ||
  error instanceof McpError ||
  error instanceof FileError;

/**
 * A failure of the action's code: what is no step failure passes as it is, every other error — a
 * remote agent's `A2AError`, a store's, a DTO's, a family's — fails the step as `StepError.Action`,
 * the original its cause (`.onError` resolves the ORIGINAL's class first, then the wrapper's, #1325).
 */
const failure = (node: string, error: unknown): unknown =>
  isNoStepFailure(error) ? error : new StepError.Action({ action: node, cause: error });

/** The action as a dry run (#1620) sees it: the runner's own check of an answer is the one a mock is held to. */
function dryStepOf(
  node: RuntimeNode,
  name: string,
  effect: StepEffectClass | undefined,
  instance: ActionInstance,
  fields: Readonly<Record<string, unknown>>,
  output: OutputShape | undefined,
): DryStep {
  return dryActionOf(node, name, effect, instance, fields, output, (value) => {
    if (output !== undefined) checkedActionValue(node.id, output, value);
  });
}

/**
 * An action: its instance from the container runs `execute(input)` with its fields from the scope;
 * the result is checked against its `output` (a `oneOf` result is told by its strict schema); without `output` it gives
 * nothing. What it throws fails the step as `StepError.Action` (the original as the cause). It
 * runs only while its holder holds the tree (#662, as an automatic undo's action, #640): the
 * holder's own fence is checked right before `execute`, after the awaited `onActionStart`.
 */
export function actionRunner(node: RuntimeNode, deps: GraphDeps<string>): NodeRunner {
  const { declaration } = node;
  if (declaration.kind !== ComponentKind.Action) throw new TypeError(`${node.id} is not an action`);
  const { output, effect, compensateWith } = declaration.options;
  const isUndoable = compensateWith !== undefined;
  // #1462: its own timeout, else the cascade's `defaults.actions.timeout` (the rule refuses neither missing)
  const timeout = (declaration.options.timeout ?? deps.config.defaults.actions?.timeout) as
    Milliseconds | undefined;
  return async (state, config) => {
    const instance: unknown = deps.container.get(node.component);
    if (!isAction(instance))
      throw new ExecutionError.OutputInvalid({ message: `${node.id} has no execute(input)` });
    const input = readInput(deps.graph, node, state);
    const name = stepNodeIdOf(node);
    await reportNodeEvent((base) =>
      deps.observer?.onActionStart({ ...base, name, input: input.fields }),
    );
    // #662: `onActionStart` is awaited (each event masked first, a model call with
    // `detectWithModel`): the holder's fence right before the action, nothing awaited in between —
    // a holder past its lease runs nothing (a hand-over: the new holder runs it)
    currentFrame()?.execution.lease?.assertHeld();
    const recorded = recordingOf(input.fields, extractRunContext(config, state.runId).clock);
    // #1713: a DecisionModel or Embeddings the action (or a service of it) uses reads through the
    // workflow's policies with the application's
    const reading = actionReadingOf(deps.pii, state);
    const result = await executed(
      () =>
        withModelReading(reading, () =>
          dryRunStep(dryStepOf(node, name, effect, instance, input.fields, output)),
        ),
      node.id,
      timeout,
      deps.clock,
    ).catch((error: unknown) => {
      // a failure under a lease lost meanwhile is a hand-over, not the action's (#1318e); a zombie's
      // write refused by a newer token is already that signal, as ExecutionError.Fenced: it stays
      // the fenced error (the evidence and audit rows say fenced), never the plain lease-lost one
      if (error instanceof ExecutionLeaseLostError || error instanceof ExecutionError.Fenced) {
        if (isUndoable) noteUnkeptUndoable(currentFrame()?.execution.lease, node.id);
      } else if (!(error instanceof StepError.ActionOutcomeUnknown))
        assertActionLease(currentFrame()?.execution.lease, node.id, isUndoable);
      const failed = failure(node.id, error);
      recorded.failed(failed);
      throw failed;
    });
    // #1318e: the fence once more before the result is committed — the action may have run long
    assertActionLease(currentFrame()?.execution.lease, node.id, isUndoable);
    await reportNodeEvent((base) => deps.observer?.onActionEnd({ ...base, name, output: result }));
    const value = recorded.valued(() =>
      output === undefined ? undefined : checkedActionValue(node.id, output, result),
    );
    return value === undefined ? { read: input.read } : { value, read: input.read };
  };
}
