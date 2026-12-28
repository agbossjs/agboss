import type { UsageRecord } from "../../finops/usage.js";
import { ComponentKind } from "../../flow/runtime/records.js";
import type {
  CompensationEntry,
  CompensationReason,
  CompensationRecord,
} from "../../flow/compensation.js";
import type { ExecutionError } from "../../core/error-families/run-errors.js";
import { COMPENSATION_TIMEOUT } from "../../flow/compensation.js";
import type { ExecutionFacts, FrameLease } from "../../flow/context/frame.js";
import {
  contextsOutsideExecution,
  tenantOfExecution,
} from "../../flow/context/runtime-contexts.js";
import type { ChildIdentityRecord } from "../../flow/runtime/child-records.js";
import {
  launchingNodeOf,
  launchingStepOf,
} from "../../flow/runtime/compensation/launching-step.js";
import type { UndoSite } from "../../flow/runtime/compensation/undo.js";
import type { SharedCleanupBound } from "../../flow/runtime/interrupt-wait.js";
import { joinKeysOf, workflowIdentityOf } from "../../flow/runtime/workflow-keys.js";
import type { GraphDeps } from "../../graph/deps.js";
import { systemClock } from "../../infrastructure/clock.js";
import type { AppDeps } from "../app-deps.js";
import { contextsOf, type TreeState as CheckpointState } from "../pause-frame.js";
import type { TreeState } from "../tree-move-types.js";
import type { UndoTakeover } from "../undo-takeover.js";
import type { ActionRun } from "../../pii/action-reading.js";

/**
 * Where each entry of a tree undoes when the tree ends without a finish (#340 PR 3): its
 * execution's frame — the root's from its checkpoint (its contexts) and the thread's owner, a
 * descendant's (a child not running in this process: paused, or before a crash) its own id and
 * workflow, found by its checkpoint namespace, under its parents up to the root (#1860) — and its
 * workflow's graph and container.
 */

/** Why the tree ends, and the lease's signal its undo runs under. */
export interface TreeUnwindCall<TCause> {
  readonly cause: TCause;
  readonly signal: AbortSignal;
  /** The lease the undo runs under: its actions fence with it (#471). */
  readonly lease: FrameLease;
  /** `TreeMoveParts.isLook`: it waits for no child on another instance. */
  readonly isLook?: boolean | undefined;
  /** Told what is still open before the first undo runs (#1878). */
  readonly takeover?: UndoTakeover | undefined;
  /** Shared `onInterrupted` cleanup bound across `PassWait`, `rootUnwind` and `passEnded`. */
  readonly cleanupBound?: SharedCleanupBound | undefined;
  /** Entries whose undo already ran and failed in this takeover: do not run them again. */
  readonly alreadyFailed?:
    | { readonly keys: ReadonlySet<string>; readonly records: readonly CompensationRecord[] }
    | undefined;
}

/** What the tree's end raises and the undo records its error event carries. */
export interface TreeUnwound<TCause> {
  /** The cause, or `ExecutionError.CompensationFailed` (caused by it) when an undo failed. */
  readonly error: TCause | ExecutionError.CompensationFailed;
  readonly compensations: readonly CompensationRecord[];
  /** Unknown-cost entries for non-undoable remote children still running after the wait bound (#1872 Option A). */
  readonly unknownSpend?: readonly UsageRecord[] | undefined;
}

/** A tree's sites: by execution id, its namespace in the checkpoint (`""` for the root). */
export interface TreeUndoSites {
  readonly deps: AppDeps;
  readonly state: TreeState;
  readonly checkpoint: CheckpointState;
  readonly ownerId: string | undefined;
  /** The undo's signal: the lease's (a lost lease is no outcome of the undo, #265). */
  readonly signal: AbortSignal;
  /** The lease the undo runs under: its actions' `executionContext.fence` (#471). */
  readonly lease: FrameLease;
  readonly reason: CompensationReason;
  readonly namespaces: ReadonlyMap<string, string>;
  /** The identity of each descendant: who launched it. */
  readonly children: ReadonlyMap<string, ChildIdentityRecord>;
}

/** The graph deps of the execution under `namespace`: down the tree by its child nodes' names. */
export function depsOfNamespace(deps: GraphDeps<string>, namespace: string): GraphDeps<string> {
  let current = deps;
  // the root's "" is one segment that names no node
  for (const segment of namespace.split("|")) {
    const parts = segment.split(":");
    // Stryker disable next-line StringLiteral: `split` always gives a first part, so the fallback is never read
    const node = current.graph.nodes.get(parts[0] ?? "");
    if (node?.kind !== ComponentKind.Workflow) break;
    if (node.component !== current.graph.type)
      current = current.childDepsOf?.(node.component) ?? current;
  }
  return current;
}

/** The facts of one execution of the tree, as its undo actions' frames read them. */
function factsOf(
  sites: TreeUndoSites,
  own: GraphDeps<string>,
  executionId: string,
): ExecutionFacts {
  const { state, checkpoint } = sites;
  const identity = workflowIdentityOf(own);
  const isRoot = executionId === state.runId;
  const startedVersion = isRoot ? state.startedVersion : identity.version;
  const contexts = contextsOf(checkpoint, state.tenantId);
  const runtime = own.contexts ?? contextsOutsideExecution(identity);
  return Object.freeze({
    executionId,
    threadId: state.threadId,
    ownerId: sites.ownerId,
    signal: sites.signal,
    workflow: Object.freeze({ ...identity, startedVersion }),
    tenant: tenantOfExecution(runtime, contexts.tenant),
    values: contexts.execution,
    lease: sites.lease,
    // #825: an undo makes business keys as its step did — their handle and their fingerprint
    correlationKey: checkpoint.piiKey ?? own.pii?.fieldKey,
    fingerprintKeys: own.fingerprintKeys,
    ...(isRoot ? {} : placeOf(sites, executionId)),
  });
}

/**
 * Where a descendant is in its tree (#1860): under its parent, up to the root — the tree every row its undo writes is
 * listed, kept and erased with. One whose identity no checkpoint gives is placed right under the root.
 */
function placeOf(
  sites: TreeUndoSites,
  executionId: string,
): Pick<ExecutionFacts, "parent" | "itemIndex"> {
  const child = sites.children.get(executionId);
  const parentId = child?.parentExecutionId ?? sites.state.runId;
  // Stryker disable next-line StringLiteral: equivalent; depsOfNamespace breaks on an unknown node name and returns deps, as for ""
  const own = depsOfNamespace(sites.deps, sites.namespaces.get(parentId) ?? "");
  const namespace = sites.namespaces.get(executionId) ?? "";
  const launch = child?.launchedBy ?? { nodeId: launchingNodeOf(namespace), visitNumber: 1 };
  const step = launchingStepOf(
    { components: joinKeysOf(own).components, graph: own.graph },
    {
      ...{ executionId: parentId, ...launch },
      ...(child?.itemIndex === undefined ? {} : { itemIndex: child.itemIndex }),
    },
  );
  return {
    parent: { execution: factsOf(sites, own, parentId), step },
    itemIndex: child?.itemIndex,
  };
}

/** The undo site of one entry: its execution's frame, its workflow's graph and container. */
export function undoSiteOf(
  sites: TreeUndoSites,
  entry: Pick<CompensationEntry, "executionId">,
): UndoSite {
  const { deps } = sites;
  // Stryker disable next-line StringLiteral: a namespace that names no node is the root's, as "" is
  const namespace = sites.namespaces.get(entry.executionId) ?? "";
  const own = depsOfNamespace(deps, namespace);
  return {
    ...{ graph: own.graph, container: own.container },
    components: joinKeysOf(own).components,
    observer: deps.observer,
    execution: factsOf(sites, own, entry.executionId),
    clock: deps.clock ?? systemClock,
    timeout: deps.compensation?.timeout ?? COMPENSATION_TIMEOUT,
    interruptTimeout: deps.compensation?.interruptTimeout,
    stepEntries: deps.stepEntries,
    reason: sites.reason,
    // #1713: the workflow the tree's record names, as loaded here (the version it started on, else the
    // current one); its checkpoint gives the run's contexts, key and tokens
    pii: own.pii,
    run: runOf(sites),
  };
}

/** What the checkpoint keeps of the run for its undo's reading (#1713). */
const runOf = ({ checkpoint, state }: TreeUndoSites): ActionRun => ({
  contexts: contextsOf(checkpoint, state.tenantId),
  piiKey: checkpoint.piiKey,
  piiTokens: checkpoint.piiTokens,
});
