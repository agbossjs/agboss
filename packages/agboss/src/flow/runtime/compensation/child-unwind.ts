import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { isCancelEnd, isCutByCancel } from "../../../app/cancel-cut.js";
import { ExecutionStoppedError } from "../../../app/lease-stopped.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import { extractRunContext, type RunContext } from "../../../core/run-context.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { GraphDeps } from "../../../graph/deps.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationReason,
  type CompensationEntry,
} from "../../compensation.js";
import { rootFactsOf, type ExecutionFacts, type Frame } from "../../context/frame.js";
import { givenUpEnd, wasGivenUp } from "../given-up.js";
import type { WorkflowIdentity } from "../step-frame.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import { assertNoneUnknown, settledChildrenOf } from "../remote/children-settling.js";
import type { StepEntry } from "../step-entries.js";
import { joinKeysOf } from "../workflow-keys.js";
import { entriesInCheckpoint } from "./checkpoint-entries.js";
import { entriesBelow, type EntriesBelow } from "./entries-below.js";
import { isFailedUndo } from "../failed-undo.js";
import { heldUndoSiteOf, isChildsEntry, takenFromChild } from "./held-entries.js";
import type { UndoSite } from "./undo.js";
import { owedAtEnd } from "./unknown-effects.js";
import { UndoStoppedError } from "./stopped-tree.js";
import { undoOf, UndoKind } from "./undo-names.js";
import { unwound, type UnwindSite } from "./unwind.js";
import {
  childUnwindingKeyOf,
  markUndone,
  markUnwinding,
  reasonOfCause,
  unwindingMarkOf,
  withUndoneMarks,
  type UnwindMarks,
} from "./unwinding-marks.js";

import type { ActionRun } from "../../../pii/action-reading.js";
import type { ExecutionStateType } from "../state.js";
/**
 * A child execution that ends without a finish undoes its own open entries before its error reaches
 * its parent (#340 Q2, PR 3): failed (`CompensationReason.ExecutionFailed`), cancelled or aborted by
 * its launch's `FailFast` (`ExecutionCancelled`). The entries are its checkpoint's (the earlier
 * passes', S3 Q-C) merged with the instance registry's (this pass's: the child's in-process last
 * state misses writes after the abort, S2); its running bodies are awaited first (Q-A), and once
 * done the child is sealed (Q-B). The undo's spend goes to the ledger at once — the parent's step
 * may never write its state. A failing undo makes the child's error `ExecutionError.CompensationFailed`,
 * which passes the parent's boundary as it is (S5). The entries its own children's finishes moved up
 * to it are its own now (#1281b): undone with them, each in its child's workflow. Durable (#340 PR 4): its undo is marked under
 * way (`@agboss/unwinding:<childExecutionId>`, with the child's own error) and each success done —
 * a child re-entered after a crash finishes the rest before its next step (`child-reentry.ts`).
 */

/** The signal of a run without a lease (outside an application). */
const NEVER_LOST: AbortSignal = new AbortController().signal;

/** Where a child that threw undoes: the child, its parent's step, the pass. */
export interface ChildUnwindSite {
  readonly deps: GraphDeps<string>;
  readonly workflow: WorkflowIdentity;
  readonly executionId: string;
  /** The child's run (its thread, owner, place in the tree). */
  readonly run: RunContext;
  readonly parent: Frame;
  readonly config: RunnableConfig;
  readonly checkpointer?: BaseCheckpointSaver | undefined;
  readonly budgets?: BudgetMeter | undefined;
  /** The child's last state streamed in process, if any. */
  readonly last: readonly CompensationEntry[];
  /** The child's own error, before its parent's boundary wrapped it: what its mark keeps. */
  readonly error: unknown;
  /** Nobody undoes the executions below the child any more (#1850): its undo covers them too, by their checkpoints. */
  readonly isAlone?: boolean | undefined;
  /** The child's last state streamed in process (#1713: its contexts, key and tokens), if any. */
  readonly state?: Pick<ExecutionStateType, "contexts" | "piiKey" | "piiTokens"> | undefined;
}

/** What the child's unwind made of its error: the error to raise, the entries it closed. */
export interface ChildUnwound {
  readonly thrown: unknown;
  readonly closed: readonly CompensationEntry[];
}

/** The child's own execution, as its undo actions' frames read it. */
function factsOf(site: ChildUnwindSite): ExecutionFacts {
  const { run, parent, workflow } = site;
  return Object.freeze({
    executionId: site.executionId,
    threadId: run.threadId,
    ownerId: run.ownerId,
    signal: run.signal,
    workflow: Object.freeze({ ...workflow, startedVersion: workflow.version }),
    tenant: parent.execution.tenant,
    values: parent.execution.values,
    ...(run.tree === undefined ? {} : { parent: run.tree.parent, itemIndex: run.tree.itemIndex }),
    // the lease its parent's node runs under (#471): the child's undo fences with it
    ...(run.lease === undefined ? {} : { lease: run.lease }),
    // #825: its business keys' handle and fingerprint, as its parent's step makes them
    ...(run.correlationKey === undefined ? {} : { correlationKey: run.correlationKey }),
    ...(run.fingerprintKeys === undefined ? {} : { fingerprintKeys: run.fingerprintKeys }),
  });
}

/** The node a namespace's last segment names: the one its execution runs under. */
const nodeOf = (namespace: string): string =>
  namespace.slice(namespace.lastIndexOf("|") + 1).replace(/:.*$/, "");

/** The child's own undo: its entries, and the ones its children's finishes moved up to it (#1281b). */
const ownBelow = (entries: readonly CompensationEntry[], executionId: string): EntriesBelow => ({
  entries,
  covers: (entry) => isChildsEntry(entry, executionId),
  has: (id) => id === executionId,
  placed: (entry) => entry,
});

/**
 * What the child's undo covers, with the entries its checkpoint holds (none without a checkpointer): its own state's, and what
 * a finished child of it moved up (#1281b) — taken as the child's step takes it, so its undo runs in that
 * child's workflow whether or not the step had saved it. The executions below it too when nobody else undoes them (#1850),
 * except after a failed undo: that ends the tree, whose root undoes every one of them.
 */
async function coveredBy(site: ChildUnwindSite, root: string): Promise<EntriesBelow> {
  const { executionId } = site;
  // Stryker disable next-line ArrayDeclaration: a stray string is no entry of the child's: its filter drops it
  if (site.checkpointer === undefined) return ownBelow([], executionId);
  const found = await entriesInCheckpoint(site.checkpointer, site.config, root);
  if (site.isAlone === true && !isFailedUndo(site.error)) return entriesBelow(found, executionId);
  const entries = found.flatMap((each) =>
    each.executionId === executionId
      ? each.entries
      : takenFromChild(each.entries, executionId, nodeOf(each.namespace)),
  );
  return ownBelow(entries, executionId);
}

/**
 * Waits until nothing of the child can complete an effect any more (#1850), before its entries are read; what stays unknown.
 * One another instance runs was told to stop by its mark. Of a child a worker runs in its own process every step is awaited,
 * for as long as the worker holds its lease: once it completed the row, nobody undoes what returns later.
 */
async function settledBelow(site: ChildUnwindSite, tree: ExecutionTree) {
  const { deps, executionId: childExecutionId, run } = site;
  const signal = run.lease?.signal ?? NEVER_LOST;
  if (run.lease !== undefined && run.lease.leaseExecutionId !== tree.rootExecutionId) {
    const isOwn = (entry: StepEntry): boolean => entry.executionId === childExecutionId;
    await deps.stepEntries?.visits.closedWhere(tree, isOwn, signal);
    signal.throwIfAborted();
  }
  return settledChildrenOf(deps.remoteChildren, {
    tree,
    childExecutionId,
    signal,
    lease: run.lease,
    isEvery: true,
  });
}

/** What of the child's run its undo's reading knows: its last state, else nothing (#1713). */
const childRunOf = ({ state, run }: ChildUnwindSite): ActionRun =>
  state === undefined
    ? {}
    : {
        contexts: state.contexts,
        piiKey: state.piiKey ?? run.correlationKey,
        piiTokens: state.piiTokens,
      };

/** Whether the child ends with its whole tree's cancel, not for a failure of its own. */
const isCancelledIn = ({ error, config }: ChildUnwindSite): boolean =>
  isCancelEnd(error) || isCutByCancel(config.signal);

/** Undoes the child's open entries; the error its parent gets: the stop, when one was accepted before the undo began. */
export async function unwoundChild(site: ChildUnwindSite, thrown: unknown): Promise<ChildUnwound> {
  try {
    return await undoneChild(site, thrown);
  } catch (error) {
    if (error instanceof UndoStoppedError) return { thrown: error, closed: [] };
    throw error;
  }
}

function childUndoBaseOf(site: ChildUnwindSite, thrown: unknown, isLeft: boolean): UndoSite {
  const { deps, executionId } = site;
  return {
    ...{ graph: deps.graph, container: deps.container },
    components: joinKeysOf(deps).components,
    observer: deps.observer,
    execution: factsOf(site),
    clock: extractRunContext(site.config, executionId).clock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    interruptTimeout: deps.compensation?.interruptTimeout,
    stepEntries: deps.stepEntries,
    reason: isLeft ? CompensationReason.ExecutionCancelled : reasonOfCause(thrown),
    // #1713: the child's undo reads through the child workflow's policies, with its run's context
    // values, key and tokens — unknown (no state of it here): a call refuses when they may be sensitive
    pii: deps.pii,
    run: childRunOf(site),
  };
}

async function undoneChild(site: ChildUnwindSite, thrown: unknown): Promise<ChildUnwound> {
  const { deps, executionId } = site;
  const rootId = rootFactsOf(site.parent.execution).executionId;
  const where = { tenantId: site.parent.execution.tenant.tenantId, rootExecutionId: rootId };
  const marks: UnwindMarks = {
    trees: deps.compensation?.trees,
    tree: where,
    key: childUnwindingKeyOf(executionId),
  };
  const isLeft = wasGivenUp(site.error, site.config.signal);
  const named = undoOf(UndoKind.Child, executionId);
  const mark = unwindingMarkOf(isLeft ? givenUpEnd(executionId) : site.error);
  await markUnwinding(marks, { ...mark, undoId: named.undoId });
  const unknown = await settledBelow(site, where);
  const undo = childUndoBaseOf(site, thrown, isLeft);
  const below = await coveredBy(site, rootId);
  const { covers } = below;
  const record = async (usage: readonly UsageRecord[]): Promise<void> => {
    await site.budgets?.record(usage);
  };
  const unwind: UnwindSite = {
    tree: where,
    beginning: { undo: named, lease: site.run.lease, cause: site.error, reason: undo.reason },
    covers,
    runs: (entry) => below.has(entry.executionId),
    lost: site.run.lease?.signal,
    known: await withUndoneMarks(marks, [...below.entries, ...site.last].filter(covers)),
    undoSiteOf: (entry) => heldUndoSiteOf(undo, deps, below.placed(entry)),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    ...{ clock: undo.clock, timeout: undo.timeout },
    // Kept for in-process children caught by a parent's `.onError` while a step inside the child
    // ignores abort past `compensationTimeout` before the root pass ends (#1852). Application tree
    // roots use the shared pass wait (`PassWait`) instead.
    isSealing: true,
    // a cancel of the whole tree ends its other executions too; whatever else ends the child does not (#1621)
    isWholeRoot: async () => (await deps.compensation?.isCancelled?.(where)) === true,
    isStopped: thrown instanceof ExecutionStoppedError,
    prices: site.budgets,
    record,
    tally: (usage) => site.budgets?.tallyForLedger(usage) ?? usage,
    onUndone: (entry) => markUndone(marks, entry),
  };
  const { closed, usage, failures, finish } = await unwound(unwind);
  await record(usage);
  assertNoneUnknown(owedAtEnd(unknown, !isLeft && isCancelledIn(site)));
  await finish();
  if (failures.length === 0) return { thrown, closed };
  return { thrown: new ExecutionError.CompensationFailed({ failures, cause: thrown }), closed };
}
