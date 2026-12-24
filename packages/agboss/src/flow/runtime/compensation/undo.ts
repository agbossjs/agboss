import { holdErrorOf } from "../../../app/hold-reason.js";
import { assertStepNotHeld } from "../../context/step-hold.js";
import { inComponent } from "../../../app/effect-guard.js";
import { handedOverOf, handedOverReason, recordedHandOver } from "../../../app/handed-over.js";
import { assertUndoing, enteredUndo } from "./undo-lease.js";
import { HandOverSite } from "../../../infrastructure/execution-audit-log.repository.js";
import type { ErrorRecord } from "../../../core/error-record.js";
import {
  ownValuesHidden,
  quotedErrorRecordOf,
  rememberQuoted,
} from "../../../pii/known-records.js";
import type { ExecutionObserverManager } from "../../../core/observer-manager.js";
import type { Class } from "../../../components/injection.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { Clock } from "../../../infrastructure/clock.js";
import { timeoutOn } from "../../../infrastructure/clock.js";
import { outcomeUnknown } from "../runners/action.js";
import { racedWith, undoTimeoutOf } from "./undo-timeout.js";
import type { Milliseconds } from "../../../units/index.js";
import type { ResolvedField } from "../../analyse/fields.js";
import { undoOf } from "../../analyse/compensation.js";
import { slotOfField } from "../../analyse/scope.js";
import {
  CompensationEntryStatus,
  CompensationStatus,
  type CompensationEntry,
  type CompensationReason,
  type CompensationRecord,
} from "../../compensation.js";
import { compensationKeyOf } from "../../context/idempotency.js";
import { runInFrame, type ExecutionFacts, type FrameSpec } from "../../context/frame.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";
import { reportNodeEvent } from "../../observers/execution-event.js";
import type { RuntimeGraph } from "../graph-model.js";
import { ComponentKind, plainRecordOf, type ComponentRecord } from "../records.js";
import { readInput } from "../scope.js";
import { inStepEntry, type StepEntries } from "../step-entries.js";
import { recordOfComponent } from "../workflow-keys.js";

import type { PiiRuntime } from "../../../pii/runtime.js";
import { actionReadingOf, type ActionRun } from "../../../pii/action-reading.js";
import { withModelReading } from "../../../pii/model-boundary.js";
/**
 * One automatic undo (#340): the undo action of an open entry runs in its own frame — its step the
 * undo action's, its key `<compensated key>:compensation`, `step.compensates` the step it undoes —
 * on what the entry's snapshot holds, with a clean-up signal of its own: it aborts after
 * `compensationTimeout`, or when the execution's lease is lost or the app stops; the execution's
 * own cancel does not. No tree or instance slot, no budget check; its services' spend is returned
 * with it. `onCompensationStart` / `onCompensationEnd` around it, the action's own events inside.
 */

/** Where an automatic undo runs. */
export interface UndoSite {
  readonly graph: RuntimeGraph;
  readonly container: { readonly get: <T>(token: Class<T>) => T };
  readonly components: ReadonlyMap<string, ComponentRecord>;
  readonly observer?: ExecutionObserverManager | undefined;
  /** The undoing execution (its `signal`: the execution's, watched for a hand-over only). */
  readonly execution: ExecutionFacts;
  readonly clock: Clock;
  readonly timeout: Milliseconds;
  readonly stepEntries?: StepEntries | undefined;
  readonly reason: CompensationReason;
  /**
   * The PII runtime of the workflow the undo action belongs to, and what of the run is known (#1713): a
   * `DecisionModel` or `Embeddings` the undo uses reads through its workflow's policies with the
   * application's. None: no PII runtime (a unit runner).
   */
  readonly pii?: PiiRuntime | undefined;
  readonly run: ActionRun;
}

/** An undo that ran: its entry, closed, and what its services cost. */
export interface Undone {
  readonly entry: CompensationEntry;
  /** The undo's record, as the closed entry keeps it. */
  readonly record: CompensationRecord;
  readonly usage: readonly UsageRecord[];
}

/** What an action is: `execute(input)`. */
interface ExecutableAction {
  execute(input: Readonly<Record<string, unknown>>): Promise<unknown>;
}

const isExecutable = (value: unknown): value is ExecutableAction =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "execute") === "function";

/** The undo action's fields, resolved like a node's (it need not be a node of the graph). */
const fieldsOf = (undo: ActionDeclaration): readonly ResolvedField[] =>
  Object.entries(undo.options.input ?? {}).map(([name, shape]) => ({
    name,
    // Stryker disable next-line StringLiteral: `readInput` reads a field by its name and slot; the label only names it in an assembly error
    label: `${undo.options.name}.${name}`,
    shape,
    ...slotOfField(shape),
    // Stryker disable next-line BooleanLiteral: `readInput` never reads `isPassThrough` (the assembly's checks do)
    isPassThrough: false,
  }));

/** The clean-up signal: the bound, a lost lease, the app's stop — never the execution's cancel. */
function cleanUpSignalOf(
  site: UndoSite,
  entry: CompensationEntry,
  declaration: ActionDeclaration,
): { readonly signal: AbortSignal; readonly expired: AbortSignal; release: () => void } {
  const bound = undoTimeoutOf(site.timeout, declaration);
  const timeout = timeoutOn(site.clock, bound, () => outcomeUnknown(entry.compensator, bound));
  const handedOver = new AbortController();
  const run = site.execution.signal;
  const watch = (): void => {
    const reason = handedOverReason(run);
    if (reason !== undefined) handedOver.abort(reason);
  };
  if (run.aborted) watch();
  else run.addEventListener("abort", watch);
  return {
    signal: AbortSignal.any([timeout.signal, handedOver.signal]),
    expired: timeout.signal,
    release: (): void => {
      timeout.release();
      run.removeEventListener("abort", watch);
    },
  };
}

/** The undo action's class and declaration, named by the compensated action's own. */
function undoActionOf(site: UndoSite, entry: CompensationEntry): [Class, ActionDeclaration] {
  const found = undoOf(site.graph.nodes.get(entry.action)?.component);
  if (found === undefined)
    throw new TypeError(`${entry.action} has no compensateWith action to undo it`);
  return [found.undo, found.compensator];
}

/** The undo's frame: the execution's facts on the clean-up signal, the undo action's step. */
function frameOf(site: UndoSite, entry: CompensationEntry, signal: AbortSignal): FrameSpec {
  const [type] = undoActionOf(site, entry);
  const record = recordOfComponent(site.components, entry.compensator, ComponentKind.Action);
  const step: StepDescriptor = {
    component: Object.freeze({ type, ...record }),
    nodeId: entry.compensator,
    visitNumber: entry.compensated.visitNumber,
    idempotencyKey: compensationKeyOf(entry.key),
    callId: undefined,
    itemIndex: entry.compensated.itemIndex,
    copyNumber: 1,
    toolLoopIteration: undefined,
    validationAttempts: 0,
    compensates: entry.compensated,
  };
  return { execution: Object.freeze({ ...site.execution, signal }), step: Object.freeze(step) };
}

/** Runs the undo action and reports it; what it threw, or `undefined` when it returned. */
async function ranUndo(
  site: UndoSite,
  entry: CompensationEntry,
  frame: FrameSpec,
  expired: AbortSignal,
): Promise<ErrorRecord | undefined> {
  const [type, declaration] = undoActionOf(site, entry);
  const instance: unknown = site.container.get(type);
  if (!isExecutable(instance)) throw new TypeError(`${entry.compensator} has no execute(input)`);
  // Stryker disable next-line ArrayDeclaration: only a history field reads outdated values, by slot, and a stray string has none
  const view = { scope: entry.input, outdatedValues: [] };
  const input = readInput(site.graph, { fields: fieldsOf(declaration) }, view).fields;
  const name = entry.compensator;
  const { compensated, reason } = { compensated: entry.compensated, reason: site.reason };
  await reportNodeEvent((base) =>
    site.observer?.onCompensationStart({ ...base, compensated, reason }),
  );
  await reportNodeEvent((base) => site.observer?.onActionStart({ ...base, name, input }));
  // #640: the observers above are awaited (and each event masked first, a model call with
  // `detectWithModel`): the fence again right before the action, nothing awaited in between
  assertUndoing(site, frame);
  let error: ErrorRecord | undefined;
  try {
    const reading = actionReadingOf(site.pii, site.run);
    const update: unknown = await withModelReading(reading, () =>
      inComponent(name, declaration.options.effect, () =>
        racedWith(Promise.resolve(instance.execute(input)), expired),
      ),
    );
    // an undo that caught a hold itself undid nothing it can vouch for
    assertStepNotHeld();
    await reportNodeEvent((base) => site.observer?.onActionEnd({ ...base, name, output: update }));
  } catch (thrown) {
    // a fenced write (#471) is a hand-over, never a failed undo: the instance that holds the lease
    // runs it again
    const handedOver = handedOverOf(thrown, undefined);
    if (handedOver !== undefined) throw recordedHandOver(handedOver, HandOverSite.Compensation);
    // a hold (#1763): the entry stays open, its undo runs once the hold is lifted
    if (holdErrorOf(thrown) !== undefined) throw thrown;
    // what it undoes is at hand here only (#1763): neither its record nor a log line quotes a `sensitive` value of it
    const { tenant, values } = site.execution;
    rememberQuoted(thrown, ownValuesHidden(site, [entry.input, tenant, values]));
    error = quotedErrorRecordOf(thrown);
  }
  const status = error === undefined ? CompensationStatus.Compensated : CompensationStatus.Failed;
  const ended = { compensated, reason, status, ...(error === undefined ? {} : { error }) };
  await reportNodeEvent((base) => site.observer?.onCompensationEnd({ ...base, ...ended }));
  return error;
}

/**
 * Undoes one open entry: its undo action run, its entry closed with the record of it. A lost lease
 * or the app's stop meanwhile is no outcome of the undo: it is thrown as it is (another instance
 * goes on).
 */
export async function undone(entry: CompensationEntry, site: UndoSite): Promise<Undone> {
  const usage: UsageRecord[] = [];
  const [, declaration] = undoActionOf(site, entry);
  const cleanUp = cleanUpSignalOf(site, entry, declaration);
  const frame: FrameSpec = {
    ...frameOf(site, entry, cleanUp.signal),
    services: {
      held: () => entry.input,
      reportUsage: (record: UsageRecord): void => {
        usage.push({ ...record, caller: `action:${entry.compensator}` });
      },
    },
  };
  const startedAt = site.clock.now();
  let leave: (() => void) | undefined;
  try {
    // a step of the tree (#484 s07): its lease taken back first when it is yielded for a
    // sibling's remote child, so the undo's fence reads a held token, never the yielded lease
    leave = await enteredUndo(site, frame);
    assertUndoing(site, frame);
    const error = await inStepEntry(site.stepEntries, frame, () =>
      runInFrame(frame, () => ranUndo(site, entry, frame, cleanUp.expired)),
    );
    const handedOver = handedOverReason(site.execution.signal);
    if (handedOver !== undefined)
      throw recordedHandOver(handedOver, HandOverSite.Compensation, frame);
    const record: CompensationRecord = {
      compensated: entry.compensated,
      compensator: plainRecordOf(frame.step.component),
      reason: site.reason,
      status: error === undefined ? CompensationStatus.Compensated : CompensationStatus.Failed,
      ...(error === undefined ? {} : { error }),
      startedAt: startedAt.toISOString(),
      endedAt: site.clock.now().toISOString(),
    };
    return {
      entry: { ...entry, status: CompensationEntryStatus.Closed, undo: record },
      record,
      usage,
    };
  } finally {
    leave?.();
    cleanUp.release();
  }
}
