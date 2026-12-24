import { ExecutionError } from "../../../core/error-families/run-errors.js";
import { ExecutionStoppedError } from "../../../app/lease-stopped.js";
import type { RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { BaseCheckpointSaver } from "../../../langchain-adapter/checkpoints.js";
import type { BudgetMeter } from "../../../budgets/execution-budgets.js";
import { extractRunContext, type RunContext } from "../../../core/run-context.js";
import type { UsageRecord } from "../../../finops/usage.js";
import type { GraphDeps } from "../../../graph/deps.js";
import { COMPENSATION_TIMEOUT, type CompensationEntry } from "../../compensation.js";
import { rootFactsOf, type ExecutionFacts, type Frame } from "../../context/frame.js";
import type { WorkflowIdentity } from "../step-frame.js";
import { joinKeysOf } from "../workflow-keys.js";
import { entriesInCheckpoint } from "./checkpoint-entries.js";
import { heldUndoSiteOf, isChildsEntry, takenFromChild } from "./held-entries.js";
import type { UndoSite } from "./undo.js";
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

/**
 * The child's entries as its checkpoint holds them (none without a checkpointer): its own state's, and what
 * a finished child of it moved up (#1281b) — taken as the child's step takes it, so its undo runs in that
 * child's workflow whether or not the step had saved it.
 */
async function checkpointed(site: ChildUnwindSite, root: string) {
  // Stryker disable next-line ArrayDeclaration: a stray string is no entry of the child's: its filter drops it
  if (site.checkpointer === undefined) return [];
  const found = await entriesInCheckpoint(site.checkpointer, site.config, root);
  const { executionId } = site;
  return found.flatMap((each) =>
    each.executionId === executionId
      ? each.entries
      : takenFromChild(each.entries, executionId, nodeOf(each.namespace)),
  );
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

/** Undoes the child's open entries; the error its parent gets. */
export async function unwoundChild(site: ChildUnwindSite, thrown: unknown): Promise<ChildUnwound> {
  const { deps, executionId } = site;
  const rootId = rootFactsOf(site.parent.execution).executionId;
  const where = { tenantId: site.parent.execution.tenant.tenantId, rootExecutionId: rootId };
  const trees = deps.compensation?.trees;
  const marks: UnwindMarks = { trees, tree: where, key: childUnwindingKeyOf(executionId) };
  await markUnwinding(marks, unwindingMarkOf(site.error));
  const undo: UndoSite = {
    ...{ graph: deps.graph, container: deps.container },
    components: joinKeysOf(deps).components,
    observer: deps.observer,
    execution: factsOf(site),
    clock: extractRunContext(site.config, executionId).clock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    stepEntries: deps.stepEntries,
    reason: reasonOfCause(thrown),
    // #1713: the child's undo reads through the child workflow's policies, with its run's context
    // values, key and tokens — unknown (no state of it here): a call refuses when they may be sensitive
    pii: deps.pii,
    run: childRunOf(site),
  };
  // its own entries, and the ones its children's finishes moved up to it (#1281b)
  const covers = (entry: CompensationEntry): boolean => isChildsEntry(entry, executionId);
  const record = async (usage: readonly UsageRecord[]): Promise<void> => {
    await site.budgets?.record(usage);
  };
  const unwind: UnwindSite = {
    tree: where,
    covers,
    runs: (entry) => entry.executionId === executionId,
    known: await withUndoneMarks(
      marks,
      [...(await checkpointed(site, rootId)), ...site.last].filter(covers),
    ),
    undoSiteOf: (entry) => heldUndoSiteOf(undo, deps, entry),
    parts: deps.compensation,
    stepEntries: deps.stepEntries,
    ...{ clock: undo.clock, timeout: undo.timeout },
    isSealing: true,
    isStopped: thrown instanceof ExecutionStoppedError,
    record,
    onUndone: (entry) => markUndone(marks, entry),
  };
  const { closed, usage, failures } = await unwound(unwind);
  await record(usage);
  if (failures.length === 0) return { thrown, closed };
  return { thrown: new ExecutionError.CompensationFailed({ failures, cause: thrown }), closed };
}
