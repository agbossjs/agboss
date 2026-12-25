import { ComponentKind } from "./runtime/records.js";
import { CompensationEntryStatus } from "./runtime/compensation/entry-status.js";
import { leavesEntry, touchesCompensations } from "./runtime/compensation/undo-target.js";
import type {
  EffectOfOtherStep,
  ForeignEffect,
  MixedEffects,
} from "./runtime/compensation/foreign-effects.js";
import type { KeyedEffect } from "./context/keyed-effects.js";
import type { ErrorRecord } from "../core/error-record.js";
import type { StepRecord } from "./context/execution-context.js";
import type { FrameSpec } from "./context/frame.js";
import type { RuntimeNode } from "./runtime/graph-model.js";
import type { NodeValue } from "./runtime/scope.js";
import type { CompensationParts } from "./runtime/compensation/registry.js";
import type { RunnableConfig } from "../langchain-adapter/runnables.js";
import { extractRunContext } from "../core/run-context.js";
import { seconds, type Milliseconds } from "../units/index.js";
import type { DtoClass } from "../dto/types.js";
import type { ExecutionStateType } from "./runtime/state.js";
import type { UsageRecord } from "../finops/usage.js";
import type { JoinUnwindSite } from "./runtime/compensation/join-unwind.js";
import type { ComponentRecord, ScopeRecords } from "./runtime/records.js";
import { lazyLoad, type Clock } from "../infrastructure/clock.js";
import type { UndoSite } from "./runtime/compensation/undo.js";
import type { ExecutionLimits } from "./runtime/limits.js";

/**
 * Declared action compensation at run time (#340): what an undo of an `@Action({ compensateWith })`
 * is recorded as (`result.compensations`, `CompensationRecord`), why it ran (`CompensationReason`),
 * how it ended (`CompensationStatus`) and the error of an automatic undo that failed
 * (`ExecutionError.CompensationFailed`). The runtime that opens, closes and runs them is loaded lazily
 * (`flow/runtime/compensation/`); this module keeps only the public names and the state channel's
 * entry, which the root import needs (QUALITY.md → Design).
 */

/** The default bound of an automatic undo action (`@Application({ compensationTimeout })`). */
export const COMPENSATION_TIMEOUT: Milliseconds = seconds(15);

/** Why an undo action ran. */
export enum CompensationReason {
  /** An `.onError` side path ran it, as `agboss check` requires. */
  SidePath = "side-path",
  /** A join failed after some of its branches finished: their undo ran before `.onError`. */
  JoinFailed = "join-failed",
  /** A quorum join went on without a branch that had already completed: its undo ran at the join (#1281). */
  QuorumExcluded = "quorum-excluded",
  /**
   * A plain step failed and its `.onError` took it: what its finished children left open was undone before
   * the side path ran (#1281, D8) — the side path cannot name a child's own undo.
   */
  StepFailed = "step-failed",
  /** The execution failed without a finish (an uncaught failure or limit). */
  ExecutionFailed = "execution-failed",
  /** The execution was cancelled (`app.cancel`). */
  ExecutionCancelled = "execution-cancelled",
}

/** How an undo action ended. */
export enum CompensationStatus {
  /** It returned: the step it undoes is undone. */
  Compensated = "compensated",
  /** It threw: the step it undoes may still hold its side effect. */
  Failed = "failed",
  /** It did not run: everything it would undo is another step's or another execution's (#1621, `CompensationRecord.skipped`). */
  Skipped = "skipped",
}

/** Whose the effects of a step are whose undo action was skipped (#1621): names and ids only. */
export interface SkippedUndo {
  /** The effects another step of the execution got too: that step's undo is the only one that runs for them. */
  readonly otherSteps: readonly EffectOfOtherStep[];
  /** The effects another execution made. */
  readonly others: readonly ForeignEffect[];
}

export { CompensationEntryStatus };

/** One undo action that ran (`result.compensations`, `ExecutionError.CompensationFailed.failures`). */
export interface CompensationRecord {
  /** The step it undoes: the action's visit (its key, its copy or item). */
  readonly compensated: StepRecord;
  /** The undo action (`compensateWith`). */
  readonly compensator: ComponentRecord;
  /** Why it ran: a side path, a failed join, … */
  readonly reason: CompensationReason;
  /** How it ended. */
  readonly status: CompensationStatus;
  /** What it threw, when it failed. */
  readonly error?: ErrorRecord;
  /** Why it did not run, when it was skipped. */
  readonly skipped?: SkippedUndo;
  /** When it started (ISO 8601, the application's `Clock`). */
  readonly startedAt: string;
  /** When it ended (ISO 8601, the application's `Clock`). */
  readonly endedAt: string;
}

/**
 * One undoable action that succeeded, as the execution's state keeps it (internal): the step, its
 * undo and its committer by name, and a snapshot of what the undo reads — its input's slots as the
 * scope held them right after the action.
 */
export interface CompensationEntry {
  /** The compensated step's idempotency key: the entry's identity. */
  readonly key: string;
  readonly executionId: string;
  /** Its place in the order the tree's undoable actions succeeded in: undone newest first. */
  readonly sequence: number;
  /** The action's node id (the launched node of a branch). */
  readonly action: string;
  readonly compensated: StepRecord;
  /** The undo action's name; empty: the action declares none, and the entry only says whose its effects are (#1621). */
  readonly compensator: string;
  /** The committing action's name; absent: a finish commits it. */
  readonly committer?: string;
  /** The launch whose branch it is (#273); absent outside a launch. */
  readonly launchId?: string;
  /** Which branch of that launch it is (its ticket's index, #1281): what a quorum join excludes it by. */
  readonly branchIndex?: number;
  /**
   * The execution whose state holds it, once a child's finish moved it up to its parent (#1281b);
   * absent: its own `executionId`.
   */
  readonly heldBy?: string;
  /**
   * The holder's nodes of the child workflows, down to the one that opened it (#1281b): where its
   * undo runs; absent: an entry of the holder's own workflow.
   */
  readonly childPath?: readonly string[];
  /**
   * The steps that launched those children, in the order of `childPath` (#1860): the parents its undo names; absent on an
   * entry moved up before.
   */
  readonly launchedBy?: readonly {
    /** The execution whose step it is. */
    readonly executionId: string;
    readonly nodeId: string;
    readonly visitNumber: number;
    readonly itemIndex?: number;
  }[];
  /** What the undo reads, by slot: as the scope held it right after the action. */
  readonly input: ScopeRecords;
  readonly status: CompensationEntryStatus;
  /**
   * The effects of the step another execution made (#1621); absent: every one is its own. The undo of a step
   * with only such is skipped; one with its own beside them is mixed: no undo runs for it, a person looks.
   */
  readonly foreign?: MixedEffects | undefined;
  /**
   * The step failed after it had made these effects (#1621): nothing undoes it on its own, as before. Kept so that an undo action
   * on its `.onError` side path knows whose the effects are, also after a restart.
   */
  readonly isFailedStep?: true;
  /** An undo action of the flow ran for it, a failed step (#1621): no later one undoes it again. */
  readonly isUndoSettled?: true;
  /** An undo action of the flow was skipped for it (#1621), and why: every later one is skipped too, and nothing else undoes it. */
  readonly undoSkipped?: MixedEffects;
  /** The effects of the step under a business key that are, or may be, its own (#1621): absent when it has none. */
  readonly effects?: StepEffects | undefined;
  /** The undo that ran, once `Closed`. */
  readonly undo?: CompensationRecord;
}

/** What the undo of a step asks the stores about before it runs (#1621). */
export interface StepEffects {
  readonly keyed: readonly KeyedEffect[];
  /** The names of its own effects without a business key: nobody else has them. */
  readonly besides: readonly string[];
}

/** One step on the way from an entry's holder down to the execution that opened it. */
export type EntryLaunch = NonNullable<CompensationEntry["launchedBy"]>[number];

/** The channel's reducer: an entry written again replaces the older one and moves to the end. */
export const mergeCompensations = (
  left: readonly CompensationEntry[],
  right: readonly CompensationEntry[],
): CompensationEntry[] => {
  const keys = new Set(right.map((entry) => entry.key));
  return [...left.filter((entry) => !keys.has(entry.key)), ...right];
};

/** Whether any entry is still open. */
export const hasOpenCompensations = (entries: readonly CompensationEntry[]): boolean =>
  entries.some((entry) => entry.status === CompensationEntryStatus.Open);

/** The undo actions that ran, in the order they ended (`result.compensations`). */
export const compensationRecordsOf = (
  entries: readonly CompensationEntry[] | undefined,
): readonly CompensationRecord[] => (entries ?? []).flatMap((entry) => entry.undo ?? []);

/** Whether a graph has an action that declares its undo: only then can its executions open an entry. */
export const hasUndoableActions = (graph: {
  readonly nodes: ReadonlyMap<string, Pick<RuntimeNode, "declaration">>;
}): boolean =>
  [...graph.nodes.values()].some(
    ({ declaration }) =>
      declaration.kind === ComponentKind.Action && declaration.options.compensateWith !== undefined,
  );

/** Where a visit ran and what it left, for its compensation entries. */
export interface VisitCompensationSite {
  readonly node: RuntimeNode;
  /** The execution's entries before the visit. */
  readonly entries: readonly CompensationEntry[];
  readonly frame: FrameSpec;
  /** The scope right after the visit's write. */
  readonly scope: ScopeRecords;
  readonly startedAt: Date;
  readonly endedAt: Date;
  /** What the visit threw, when its `.onError` took it. */
  readonly failure?: unknown;
  readonly parts?: CompensationParts | undefined;
  /** The place in the tree's durable order the visit's new entry takes (#1281), claimed before the visit writes. */
  readonly sequence?: number | undefined;
  /** A branch of a launch (#273): its launch, and its own value (written by the join only). */
  readonly branch?: {
    readonly launchId: string;
    readonly branchIndex?: number | undefined;
    readonly value: NodeValue | undefined;
    readonly dtos: ReadonlyMap<string, DtoClass>;
  };
}

/** The entries a visit writes into the `compensations` channel; the runtime loaded only when needed. */
export async function compensationsOfVisit(
  site: VisitCompensationSite,
): Promise<{ readonly compensations?: CompensationEntry[] }> {
  if (!leavesEntry(site)) return {};
  const { entriesOfVisit } = await lazyLoad(import("./runtime/compensation/visit-entries.js"));
  const { claimedSequence, opensEntry } = await lazyLoad(
    import("./runtime/compensation/durable-order.js"),
  );
  const sequence = opensEntry(site) ? await claimedSequence(site) : undefined;
  const written = entriesOfVisit(sequence === undefined ? site : { ...site, sequence });
  return written.length === 0 ? {} : { compensations: [...written] };
}

/**
 * A visit of an undo action that a limit held back before it ran, whose `.onError` took the error
 * (#675): with what its owed undo runs.
 */
export interface HeldVisitSite extends VisitCompensationSite {
  readonly clock: Clock;
  readonly deps: Pick<
    UndoSite,
    "graph" | "container" | "components" | "observer" | "stepEntries" | "pii"
  > & {
    readonly limits: ExecutionLimits;
  };
  /** What of the run the owed undo's reading knows (#1713). */
  readonly run: UndoSite["run"];
}

/** What the owed undo of a held-back visit writes: its entry closed, and the undo's spend. */
export interface HeldUndo {
  readonly compensations?: CompensationEntry[];
  readonly usage?: UsageRecord[];
}

/**
 * The entry a held-back undo action owes is undone as an undo, never closed as failed (#675): the
 * money goes back; the runtime is loaded only for a visit that touches an open entry.
 */
export async function compensationsOfHeldVisit(site: HeldVisitSite): Promise<HeldUndo> {
  if (!touchesCompensations(site.node, site.entries)) return {};
  const { heldUndoOf } = await lazyLoad(import("./runtime/compensation/held-undo.js"));
  return heldUndoOf(site);
}

/** A branch of a launch that ended with its node's answer (#273). */
export interface BranchCompensationSite {
  readonly node: RuntimeNode;
  /** The state the branch ran on: the scope at the launch. */
  readonly view: ExecutionStateType;
  readonly frame: FrameSpec;
  readonly config: RunnableConfig | undefined;
  readonly branch: Omit<NonNullable<VisitCompensationSite["branch"]>, "dtos">;
  /** What it threw (#1621): it opens no undo, but a later undo action has to know whose its effects are. */
  readonly failure?: unknown;
  readonly deps: {
    readonly graph: { readonly dtos: ReadonlyMap<string, DtoClass> };
    readonly compensation?: CompensationParts | undefined;
  };
}

/** The entry an undoable action's branch opens as it ends: undone by its join when it fails. */
export function compensationsOfBranch(
  site: BranchCompensationSite,
): Promise<{ readonly compensations?: CompensationEntry[] }> {
  const { node, view, frame, deps } = site;
  const now = extractRunContext(site.config, view.runId).clock.now();
  const branch = { ...site.branch, dtos: deps.graph.dtos };
  return compensationsOfVisit({
    node,
    entries: view.compensations,
    frame,
    scope: view.scope,
    branch,
    parts: deps.compensation,
    failure: site.failure,
    startedAt: now,
    endedAt: now,
  });
}

/** What a failed join's undo writes when a side path takes the failure: its entries and spend. */
export interface FailedJoinUndo {
  readonly compensations?: CompensationEntry[];
  readonly usage?: UsageRecord[];
}

/**
 * A failed join undoes its finished undoable branches before `.onError` or the failure (#340
 * Q3), a child workflow's branch the entries its finish moved up (#1281b): the runtime is loaded
 * only for a launch of an action that declares its undo, or of a child workflow.
 */
export async function compensationsOfFailedJoin(site: JoinUnwindSite): Promise<FailedJoinUndo> {
  const kinds = site.ticket.branches.map((branch) => site.deps.graph.nodes.get(branch.node)?.kind);
  const canLeave = kinds.some(
    (kind) => kind === ComponentKind.Action || kind === ComponentKind.Workflow,
  );
  if (!canLeave) return {};
  const { canLeaveEntries } = await lazyLoad(import("./runtime/compensation/held-entries.js"));
  const isUndoable = site.ticket.branches.some((branch) => canLeaveEntries(site.deps, branch.node));
  if (!isUndoable) return {};
  const { unwoundJoin } = await lazyLoad(import("./runtime/compensation/join-unwind.js"));
  return unwoundJoin(site);
}
