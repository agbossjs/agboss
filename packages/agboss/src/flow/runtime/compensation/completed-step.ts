import { inComponent } from "../../../app/effect-guard.js";
import { handedOverOf, recordedHandOver } from "../../../app/handed-over.js";
import { ExecutionCancelledError } from "../../../core/errors.js";
import { HandOverSite } from "../../../infrastructure/execution-audit-log.repository.js";
import { actionReadingOf } from "../../../pii/action-reading.js";
import { withModelReading } from "../../../pii/model-boundary.js";
import type { UsageRecord } from "../../../finops/usage.js";
import { undoOf } from "../../analyse/compensation.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";
import type { CompensationEntry } from "../../compensation.js";
import { runInFrame, type FrameLease, type FrameSpec } from "../../context/frame.js";
import { readCallsOf } from "../../context/effect-makers.js";
import { idempotencyKeyOf } from "../../context/idempotency.js";
import { assertStepNotHeld } from "../../context/step-hold.js";
import { reportNodeEvent } from "../../observers/execution-event.js";
import { unrefusedBudgetServicesOf } from "../budget-services.js";
import type { RuntimeNode } from "../graph-model.js";
import { ComponentKind } from "../records.js";
import { checkedActionValue, type ActionInstance } from "../runners/action.js";
import { readInput, type NodeValue } from "../scope.js";
import type { ExecutionStateType } from "../state.js";
import { inStepEntry } from "../step-entries.js";
import { valueExitOf, visitWrite } from "../visit-write.js";
import { recordOfComponent } from "../workflow-keys.js";
import { claimedSequence } from "./durable-order.js";
import type { CompensationParts } from "./registry.js";
import { assertUndoing, enteredUndo } from "./undo-lease.js";
import { cleanUpSignalOf, racedWith } from "./undo-timeout.js";
import type { UndoSite } from "./undo.js";
import { openedBy } from "./visit-entries.js";

/**
 * An action a cancel cut off in a call that was carried out after all (#1843). Its undo reads what the action returns, which
 * nobody has: its own code runs once more, under its own key, outside the graph, and the undo it owes is opened from what it
 * gives. The tree's durable cancel refuses it every new effect, and its signal is aborted from the start: it only reads how
 * its own calls ended. Nothing after it runs.
 */

/** Which visit it was, and what it read. */
export interface CutOffStep {
  readonly node: RuntimeNode;
  readonly nodeId: string;
  readonly visitNumber: number;
  readonly itemIndex?: number | undefined;
  readonly copyNumber: number;
  /** The state the visit started from: a branch's own view of it. */
  readonly state: ExecutionStateType;
  readonly branch?: { readonly launchId: string; readonly branchIndex: number } | undefined;
  /** Present when the checkpoint holds an `__error__` write for the task; absent when no ending was written. */
  readonly errorWrite?: { readonly name: string } | undefined;
}

/** Where it runs: as its undo does, with the tree's registry. */
export interface CompletionSite extends UndoSite {
  readonly parts?: CompensationParts | undefined;
  /** Told what the step spends, as it spends it. */
  readonly spent: (record: UsageRecord) => void;
  /** Told which outbound call keys the re-run read or received an outcome for. */
  readonly onReadCalls?: ((keys: ReadonlySet<string>) => void) | undefined;
}

const isAction = (value: unknown): value is ActionInstance =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "execute") === "function";

/** The lease, which notes a refusal instead of telling its holder: the tree's end is under way already. */
function watchedLease(lease: FrameLease, refused: (cause: Error) => void): FrameLease {
  return new Proxy(lease, {
    get(target, property) {
      if (property === "cancelFound") return refused;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

/** The frame of the step: its own key, its signal aborted; `whole`, what ends this run, is not. */
function frameOf(
  site: CompletionSite,
  step: CutOffStep,
  ends: {
    readonly signal: AbortSignal;
    readonly refused: (cause: Error) => void;
    readonly input: Readonly<Record<string, unknown>>;
  },
): FrameSpec {
  const { node, nodeId, visitNumber, itemIndex, copyNumber } = step;
  const { execution, components, pii } = site;
  const { executionId, lease } = execution;
  const message = `execution ${executionId} was cancelled: ${nodeId} runs again only for its undo`;
  return {
    execution: Object.freeze({
      ...execution,
      signal: AbortSignal.abort(new ExecutionCancelledError({ message })),
      observability: pii?.observability ?? execution.observability,
      ...(lease === undefined ? {} : { lease: watchedLease(lease, ends.refused) }),
    }),
    step: Object.freeze({
      component: Object.freeze({
        type: node.component,
        ...recordOfComponent(components, node.id, ComponentKind.Action),
      }),
      ...{ nodeId, visitNumber, itemIndex, copyNumber },
      idempotencyKey: idempotencyKeyOf({ executionId, nodeId, visitNumber, itemIndex }),
      callId: undefined,
      toolLoopIteration: undefined,
      validationAttempts: 0,
      isForUndo: true,
    }),
    whole: ends.signal,
    services: {
      // it reads calls that ended, maybe before what the ledger still keeps: their prices are booked as a replay's (#1609)
      ...(site.prices === undefined ? {} : unrefusedBudgetServicesOf(site.prices)),
      input: () => ends.input,
      reportUsage: (record: UsageRecord): void => {
        site.spent({ ...record, caller: `action:${node.id}` });
      },
    },
  };
}

/** What the action's code returns, its events around it. */
async function returned(
  site: CompletionSite,
  { node, nodeId: name }: CutOffStep,
  input: Readonly<Record<string, unknown>>,
  expired: AbortSignal,
): Promise<unknown> {
  const instance: unknown = site.container.get(node.component);
  if (!isAction(instance)) throw new TypeError(`${node.id} has no execute(input)`);
  await reportNodeEvent((base) => site.observer?.onActionStart({ ...base, name, input }));
  const reading = actionReadingOf(site.pii, site.run);
  const output = await withModelReading(reading, () =>
    inComponent(node.id, "idempotent", () =>
      racedWith(
        Promise.resolve().then(() => instance.execute(input)),
        expired,
      ),
    ),
  );
  assertStepNotHeld();
  await reportNodeEvent((base) => site.observer?.onActionEnd({ ...base, name, output }));
  return output;
}

/** The scope right after the visit: what its undo reads from. */
function scopeAfter(
  { graph }: CompletionSite,
  { node, state, branch }: CutOffStep,
  value: NodeValue | undefined,
  read: ReturnType<typeof readInput>["read"],
) {
  // a branch's value is written by its join only: its entry reads it from the branch itself
  if (branch !== undefined) return state.scope;
  const outcome = { read, ...(value === undefined ? {} : { value }) };
  const exit = valueExitOf(node, outcome);
  return visitWrite(node, state, exit, outcome, graph.provenance).scope ?? state.scope;
}

/** The declaration of an action whose code may run twice, and which has an undo. */
function repeatableActionOf({ id, component }: RuntimeNode): ActionDeclaration {
  const action = undoOf(component)?.action;
  if (action === undefined) throw new TypeError(`${id} has no compensateWith action`);
  const { effect } = action.options;
  if (effect !== "idempotent")
    throw new TypeError(`${id} is "${effect}": its code is not run again by itself`);
  return action;
}

/** Runs the action's code once more and gives the open entry of its undo; rejects when that cannot be learned. */
export async function completedForUndo(
  site: CompletionSite,
  step: CutOffStep,
): Promise<CompensationEntry> {
  const { node, state, branch } = step;
  const action = repeatableActionOf(node);
  const { output } = action.options;
  const refusals: Error[] = [];
  const refused = (cause: Error): void => void refusals.push(cause);
  const { fields, read } = readInput(site.graph, node, state);
  const cleanUp = cleanUpSignalOf(site, { compensator: node.id }, action);
  const frame = frameOf(site, step, { signal: cleanUp.signal, refused, input: fields });
  const startedAt = site.clock.now();
  let leave: (() => void) | undefined;
  try {
    leave = await enteredUndo(site, frame);
    assertUndoing(site, frame);
    const result = await inStepEntry(site.stepEntries, frame, () =>
      runInFrame(frame, () => returned(site, step, fields, cleanUp.expired)),
    );
    // refused an effect and went on without it: what it returned is not what it would have
    if (refusals[0] !== undefined) throw refusals[0];
    assertUndoing(site, frame);
    site.onReadCalls?.(readCallsOf(frame.step));
    const value = output === undefined ? undefined : checkedActionValue(node.id, output, result);
    const visit = {
      ...{ node, entries: state.compensations, frame, parts: site.parts, startedAt },
      scope: scopeAfter(site, step, value, read),
      endedAt: site.clock.now(),
      ...(branch === undefined ? {} : { branch: { ...branch, value, dtos: site.graph.dtos } }),
    };
    const entry = openedBy({ ...visit, sequence: await claimedSequence(visit) });
    if (entry === undefined) throw new TypeError(`${node.id} opened no undo`);
    return entry;
  } catch (error) {
    const handedOver = handedOverOf(error, site.execution.signal);
    if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.Step, frame);
    throw error;
  } finally {
    leave?.();
    cleanUp.release();
  }
}
