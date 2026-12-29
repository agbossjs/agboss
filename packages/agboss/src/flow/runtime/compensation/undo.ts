import { askedFor, type LeftUndone, type UndoAsks } from "./undo-asks.js";
import { holdErrorOf } from "../../../app/hold-reason.js";
import { interruptServicesOf } from "../interrupt-services.js";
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
import { isExecutable, undoActionOf, undoFieldsOf } from "./undo-action.js";
import type { Class } from "../../../components/injection.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { Clock } from "../../../infrastructure/clock.js";
import { cleanUpSignalOf, racedWith } from "./undo-timeout.js";
import type { Milliseconds } from "../../../units/index.js";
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
import { reportNodeEvent } from "../../observers/execution-event.js";
import type { RuntimeGraph } from "../graph-model.js";
import { ComponentKind, plainRecordOf, type ComponentRecord } from "../records.js";
import { assertInputPresent, readInput } from "../scope.js";
import { inStepEntry, type StepEntries } from "../step-entries.js";
import { recordOfComponent } from "../workflow-keys.js";
import { unrefusedBudgetServicesOf, type PriceHolds } from "../budget-services.js";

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
  /** `executionLimits.shutdownTimeout`: the bound of the undo's `onInterrupted` cleanups. */
  readonly interruptTimeout?: Milliseconds | undefined;
  readonly stepEntries?: StepEntries | undefined;
  readonly reason: CompensationReason;
  /**
   * The PII runtime of the workflow the undo action belongs to, and what of the run is known (#1713): a
   * `DecisionModel` or `Embeddings` the undo uses reads through its workflow's policies with the
   * application's. None: no PII runtime (a unit runner).
   */
  readonly pii?: PiiRuntime | undefined;
  readonly run: ActionRun;
  /** The undo this one belongs to, by its name on the tree's fence row (`unwound` sets it). */
  readonly undoId?: string | undefined;
  /** The budgets the prices of its calls count in, refusing none (`unwound` sets it, #1609). */
  readonly prices?: PriceHolds | undefined;
  /** Counts what the undo spends the moment it is reported, its action still at work (`unwound` sets it, #1609). */
  readonly tally?: ((usage: readonly UsageRecord[]) => readonly UsageRecord[]) | undefined;
}

/** An undo that ran: its entry, closed, and what its services cost. */
export interface Undone {
  readonly entry: CompensationEntry;
  /** The undo's record, as the closed entry keeps it. */
  readonly record: CompensationRecord;
  readonly usage: readonly UsageRecord[];
}

/** Takes what an undo spent that a hold or a hand-over cut off (#1872): it returns nothing, and runs again later. */
export type CutUndoSpend = (usage: readonly UsageRecord[]) => void | Promise<void>;

/** The undo's frame: the execution's facts on the clean-up signal, the undo action's step. */
function frameOf(site: UndoSite, entry: CompensationEntry, signal: AbortSignal): FrameSpec {
  const [type] = undoActionOf(site.graph, entry);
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
  // what the undo stores of its calls is masked by the policies of the workflow the undo belongs to, as its step's was (#505)
  const observability = site.pii?.observability ?? site.execution.observability;
  const { undoId } = site;
  const execution = Object.freeze({ ...site.execution, signal, observability, undoId });
  return { execution, step: Object.freeze(step) };
}

/** Runs the undo action and reports it; what it threw, or `undefined` when it returned. */
async function ranUndo(
  site: UndoSite,
  entry: CompensationEntry,
  frame: FrameSpec,
  expired: AbortSignal,
): Promise<ErrorRecord | undefined> {
  const [type, declaration] = undoActionOf(site.graph, entry);
  const instance: unknown = site.container.get(type);
  if (!isExecutable(instance)) throw new TypeError(`${entry.compensator} has no execute(input)`);
  // Stryker disable next-line ArrayDeclaration: only a history field reads outdated values, by slot, and a stray string has none
  const view = { scope: entry.input, outdatedValues: [] };
  const name = entry.compensator;
  const node = { id: name, fields: undoFieldsOf(declaration) };
  // an undo without a value it needs would report done what it never undid: the tree is held, the entry stays open
  assertInputPresent(site.graph, node, view);
  const input = readInput(site.graph, node, view).fields;
  const compensated = entry.compensated;
  const reason = site.reason;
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

/** The undo in its frame, under its lease: asked for first, then run; the record of it, or why it is left to a person. */
async function recordedUndo(
  { site, frame, entry }: { site: UndoSite; frame: FrameSpec; entry: CompensationEntry },
  asks: UndoAsks,
  expired: AbortSignal,
): Promise<CompensationRecord | LeftUndone> {
  const startedAt = site.clock.now().toISOString();
  assertUndoing(site, frame);
  const { left, skipped } = await askedFor({ site, frame, entry }, asks);
  if (asks.isLeft || left !== undefined) return { left };
  const { compensated } = entry;
  const compensator = plainRecordOf(frame.step.component);
  const told = { compensated, compensator, reason: site.reason, startedAt };
  const ended = () => ({ endedAt: site.clock.now().toISOString() });
  if (skipped !== undefined)
    return { ...told, status: CompensationStatus.Skipped, skipped, ...ended() };
  const error = await inStepEntry(site.stepEntries, frame, () =>
    runInFrame(frame, () => ranUndo(site, entry, frame, expired)),
  );
  const handedOver = handedOverReason(site.execution.signal);
  if (handedOver !== undefined)
    throw recordedHandOver(handedOver, HandOverSite.Compensation, frame);
  return error === undefined
    ? { ...told, status: CompensationStatus.Compensated, ...ended() }
    : { ...told, status: CompensationStatus.Failed, error, ...ended() };
}

/**
 * Undoes one open entry: its undo action run, its entry closed with the record of it — or not run, when what it would undo is
 * not the step's own (#1621). A lost lease or the app's stop meanwhile is no outcome of the undo: it is thrown as it is (another
 * instance goes on), what the undo spent by then given to `cut`.
 */
export async function undone(
  entry: CompensationEntry,
  site: UndoSite,
  asks: UndoAsks,
  cut: CutUndoSpend = () => undefined,
): Promise<Undone | LeftUndone> {
  const usage: UsageRecord[] = [];
  const [, declaration] = undoActionOf(site.graph, entry);
  const cleanUp = cleanUpSignalOf(site, entry, declaration);
  const base = frameOf(site, entry, cleanUp.signal);
  const frame: FrameSpec = {
    ...base,
    // its bound ends the undo alone: a refund still out then is of unknown outcome (#1843)
    whole: cleanUp.handedOver,
    services: {
      // an undo is never held by its own cleanups
      ...interruptServicesOf(base, {
        timeout: site.interruptTimeout ?? site.timeout,
        sleep: (delay, signal) => site.clock.sleep(delay, signal),
        now: () => site.clock.monotonicNow(),
        observer: site.observer,
      }),
      ...(site.prices === undefined ? {} : unrefusedBudgetServicesOf(site.prices)),
      held: () => entry.input,
      reportUsage: (record: UsageRecord): void => {
        const own = [{ ...record, caller: `action:${entry.compensator}` }];
        usage.push(...(site.tally?.(own) ?? own));
      },
    },
  };
  let leave: (() => void) | undefined;
  try {
    // a step of the tree (#484 s07): its lease taken back first when it is yielded for a
    // sibling's remote child, so the undo's fence reads a held token, never the yielded lease
    leave = await enteredUndo(site, frame);
    const record = await recordedUndo({ site, frame, entry }, asks, cleanUp.expired);
    if ("left" in record) return record;
    return {
      entry: { ...entry, status: CompensationEntryStatus.Closed, undo: record },
      record,
      usage,
    };
  } catch (error) {
    await cut(usage);
    throw error;
  } finally {
    leave?.();
    cleanUp.release();
  }
}
