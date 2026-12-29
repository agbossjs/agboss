import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { ExecutionStoppedError } from "../../../app/lease-stopped.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import { extractRunContext } from "../../../core/run-context.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import type { CompensationEntry, FailedJoinUndo } from "../../compensation.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationEntryStatus,
  CompensationReason,
} from "./entry-status.js";
import { rootFactsOf } from "../../context/frame.js";
import type { JoinDeps } from "../launch/join-node.js";
import type { LaunchTicket } from "../launch/records.js";
import type { ExecutionStateType } from "../state.js";
import { stepFrameAt } from "../step-frame.js";
import type { UndoSite } from "./undo.js";
import { assertNotStopped } from "./stopped-tree.js";
import { undoOf, UndoKind } from "./undo-names.js";
import { unwound, type UnwindSite } from "./unwind.js";
import { markUndone, withUndoneMarks, type UndoneMarks } from "./unwinding-marks.js";
import { heldUndoSiteOf, holderOf } from "./held-entries.js";

/**
 * The automatic undo of a failed join (#340 Q3, `CompensationReason.JoinFailed`): before its
 * `.onError` side path runs — or the branch's error fails the execution — the launch's
 * finished undoable branches are undone, newest first. It first awaits the launch's branches whose
 * bodies still run (#340 Q-A, up to `compensationTimeout`), so one that returns meanwhile is undone
 * too; the entries are the state's and the instance registry's. An undo that fails does not stop
 * the others; then the execution fails with `ExecutionError.CompensationFailed` (its cause the branch's error),
 * which no side path takes — the undo's spend written to the ledger first (#340 S4). A child
 * workflow's branch is undone the same way (#1281b): the entries its finish moved up to the
 * launching execution, each in the child's own workflow, newest first with the actions'. Durable once
 * (#607): each undo that succeeded is marked done in the tree's store
 * (`@agboss/compensated/<compensationKey>`) before the next undo starts and before the join's update
 * or error is written, and the entries are read through those marks first — so a holder that takes
 * the tree over and runs the join again, or undoes the root, skips what was undone. The branches that
 * finished are kept with the launch and never run again, so none asks for an effect whose undo has begun.
 */

/** Where a failed join undoes: its state, config, launch, deps, and the branch's error. */
export interface JoinUnwindSite {
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
  readonly ticket: LaunchTicket;
  readonly deps: JoinDeps;
  /** The error the join fails with: the cause of a `ExecutionError.CompensationFailed`. */
  readonly cause: unknown;
  /**
   * A quorum join that went on (#1281): only the entries of these branches (their ticket indexes —
   * completed, yet not counted) are undone, as `CompensationReason.QuorumExcluded`; absent: a failed
   * join, every entry of the launch.
   */
  readonly excluded?: ReadonlySet<number> | undefined;
}

/** The undo site of the join: the launching step's execution, the instance's parts. */
function undoSiteOf(site: JoinUnwindSite): UndoSite & { readonly tree: ExecutionTree } {
  const { state, config, ticket, deps } = site;
  const node = deps.graph.nodes.get(ticket.launcher);
  if (node === undefined) throw new TypeError(`${ticket.launcher} is not a node of the graph`);
  const { execution } = stepFrameAt({ node, visitNumber: ticket.visitNumber }, state, config, deps);
  const tree = {
    tenantId: execution.tenant.tenantId,
    rootExecutionId: rootFactsOf(execution).executionId,
  };
  return {
    ...{ graph: deps.graph, container: deps.container, components: deps.components },
    observer: deps.observer,
    execution,
    clock: extractRunContext(config, state.runId).clock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    interruptTimeout: deps.compensation?.interruptTimeout,
    stepEntries: deps.stepEntries,
    reason:
      site.excluded === undefined
        ? CompensationReason.JoinFailed
        : CompensationReason.QuorumExcluded,
    tree,
    // #1713: an undo's DecisionModel / Embeddings read through the workflow's policies
    pii: deps.pii,
    run: { contexts: state.contexts, piiKey: state.piiKey, piiTokens: state.piiTokens },
  };
}

/** The join's unwind: its launch's entries and branches, never sealed (the execution goes on). */
async function unwindSiteOf(site: JoinUnwindSite): Promise<UnwindSite> {
  const undo = undoSiteOf(site);
  const { executionId } = undo.execution;
  const { excluded } = site;
  const branches = site.ticket.branches.filter(
    (branch) => excluded === undefined || excluded.has(branch.index),
  );
  const ids = new Set(branches.map((branch) => branch.nodeId));
  // the launching execution's own entries of the launch, and the ones its child branches' finishes
  // moved up to it (#1281b)
  const covers = (entry: CompensationEntry): boolean =>
    entry.launchId === site.ticket.launchId &&
    holderOf(entry) === executionId &&
    // an entry of no branch is none of the excluded ones: -1 is no index
    (excluded === undefined || excluded.has(entry.branchIndex ?? -1));
  const marks: UndoneMarks = { trees: site.deps.compensation?.trees, tree: undo.tree };
  return {
    tree: undo.tree,
    beginning: {
      undo: undoOf(
        excluded === undefined ? UndoKind.Join : UndoKind.Quorum,
        executionId,
        site.ticket.launchId,
      ),
      lease: undo.execution.lease,
      cause: site.cause,
      reason: undo.reason,
      excluded: [...(excluded ?? [])],
    },
    covers,
    runs: (entry) => entry.executionId === executionId && ids.has(entry.nodeId),
    lost: undo.execution.lease?.signal,
    known: await withUndoneMarks(marks, site.state.compensations.filter(covers)),
    others: site.state.compensations,
    goesOn: executionId,
    // a child's entry undoes in its own workflow, under the launching step's lease (#1281b)
    undoSiteOf: (entry) => heldUndoSiteOf(undo, site.deps, entry),
    parts: site.deps.compensation,
    stepEntries: undo.stepEntries,
    clock: undo.clock,
    timeout: undo.timeout,
    isSealing: false,
    budgets: site.deps.limits.budgets,
    prices: site.deps.limits.budgets,
    isStopped: site.cause instanceof ExecutionStoppedError,
    record: (usage) => site.deps.limits.budgets.record(usage),
    tally: (usage) => site.deps.limits.budgets.tally(usage),
    onUndone: (entry) => markUndone(marks, entry),
  };
}

/**
 * Undoes the failed join's finished undoable branches, newest first: the entries closed and their
 * undo's spend for the join's update, or `ExecutionError.CompensationFailed` when one of them failed.
 */
export async function unwoundJoin(site: JoinUnwindSite): Promise<FailedJoinUndo> {
  const { state, config, ticket, deps } = site;
  const node = deps.graph.nodes.get(ticket.launcher);
  // a visit of the tree, as a failed step's: the seal of the tree's own undo stands until it is over, so a join that hung
  // while the tree ended finds what it covers undone and undoes nothing a second time
  const leave =
    node &&
    deps.stepEntries?.visits.enter(
      stepFrameAt({ node, visitNumber: ticket.visitNumber }, state, config, deps),
      { isUndoable: false },
    );
  try {
    return await undoneJoin(site);
  } finally {
    leave?.();
  }
}

async function undoneJoin(site: JoinUnwindSite): Promise<FailedJoinUndo> {
  const unwind = await unwindSiteOf(site);
  const { closed, usage, failures, finish } = await unwound(unwind);
  if (failures.length > 0) {
    await unwind.record(usage);
    await assertNotStopped(unwind.beginning.lease, unwind.tree);
    throw new ExecutionError.CompensationFailed({ failures, cause: site.cause });
  }
  await finish();
  return { compensations: [...undoneEarlier(site, unwind), ...closed], usage: [...usage] };
}

/**
 * The entries an earlier pass undid (#607), closed by their marks: the state still holds them open
 * (that pass's update never became durable), so the join's update closes them — a finish never
 * commits what was undone, and the execution's records list each undo once.
 */
function undoneEarlier(site: JoinUnwindSite, unwind: UnwindSite): readonly CompensationEntry[] {
  const open = new Set(
    site.state.compensations
      .filter((entry) => entry.status === CompensationEntryStatus.Open)
      .map((entry) => entry.key),
  );
  return unwind.known.filter(
    (entry) => entry.status === CompensationEntryStatus.Closed && open.has(entry.key),
  );
}
