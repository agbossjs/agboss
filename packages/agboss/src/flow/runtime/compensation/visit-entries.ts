import { ComponentKind } from "../records.js";
import { errorRecordOf } from "../../../core/error-record.js";
import { valueWrite } from "../../analyse/flow-graph.js";
import { slotOfField } from "../../analyse/scope.js";
import { withSlices } from "../../analyse/slices.js";
import { actionDeclarationOf, undoOf } from "../../analyse/compensation.js";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
  type CompensationRecord,
  type VisitCompensationSite,
} from "../../compensation.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import type { ActionDeclaration } from "../../decorators/declaration.js";
import { isValueShape } from "../../dto-wrappers.js";
import type { ScopeRecords } from "../records.js";
import { recordsOfWrites } from "../scope.js";
import { effectsOfStep } from "../../context/effect-makers.js";
import { stepEffectsOf } from "./step-effects.js";
import { foreignEffectsOf } from "./foreign-effects.js";
import { NO_UNDO } from "./entry-status.js";
import { lookedAtBy } from "./skipped-undo.js";
import { skippedEntries } from "./undo-choice.js";
import { branchOf, factsOf, sequenceOf, type VisitFacts } from "./visit-facts.js";
import { withKeptOwners } from "./undo-owner.js";
import { holderOf, isOwnEntry, movedToParent } from "./held-entries.js";

/**
 * What one visit does to the execution's undoable actions (#340): an action with `compensateWith`
 * that succeeded opens an entry — its step, its undo and committer by name, and what its undo reads
 * from the scope right after it (a branch's: the scope at the launch and its own value); the
 * committing action commits the open entries it commits; an undo action on a side path closes the
 * open entry its values name (`CompensationReason.SidePath`: `Compensated`, or `Failed` with its
 * error when its own `.onError` took the failure); a root's finish commits the open entries without
 * `committedBy`, a child's moves every open one it holds up to its parent (#1281b). Each entry
 * written is mirrored in the instance's registry at once.
 */

/** The scope the undo reads from: a branch's own value added as an edge would write it, a list with the items of each class. */
function scopeAfter(site: VisitCompensationSite, action: ActionDeclaration): ScopeRecords {
  const { branch, node } = site;
  if (branch?.value === undefined) return site.scope;
  const { output } = action.options;
  const { variant } = branch.value;
  const shape = variant === undefined ? output : branch.dtos.get(variant);
  if (!isValueShape(shape)) return site.scope;
  const at = { node, visitNumber: site.frame.step.visitNumber, builtFrom: [], scope: site.scope };
  const writes = withSlices([valueWrite(shape, false)]);
  return { ...site.scope, ...recordsOfWrites(at, writes, branch.value) };
}

/** The slots the undo reads, as the scope holds them right after the action. */
function snapshotFor(compensator: ActionDeclaration, scope: ScopeRecords): ScopeRecords {
  const slots = Object.values(compensator.options.input ?? {}).map(
    (shape) => slotOfField(shape).slot,
  );
  return Object.fromEntries(
    slots.flatMap((slot) => {
      const record = scope[slot];
      return record === undefined ? [] : [[slot, record]];
    }),
  );
}

/** What the step noted of its effects (#1621): whose they are, and which its undo asks the stores about. */
function noted(step: StepDescriptor): Partial<CompensationEntry> {
  const foreign = foreignEffectsOf(step);
  const effects = stepEffectsOf(step);
  return {
    ...(foreign === undefined ? {} : { foreign }),
    ...(effects === undefined ? {} : { effects }),
  };
}

/**
 * What a visit without an undo leaves when it got an effect under a business key (#1621): nothing undoes it. It tells a later
 * visit that is given the effect again whether this one stands, so that the effect is no other's, or failed.
 */
function madeWithoutUndo(
  site: VisitCompensationSite,
  facts: VisitFacts,
): CompensationEntry | undefined {
  const effects = stepEffectsOf(site.frame.step);
  if (effects?.keyed.some(({ isDeclined }) => isDeclined !== true) !== true) return undefined;
  return {
    key: facts.step.idempotencyKey,
    executionId: facts.executionId,
    sequence: sequenceOf(site, facts.tree),
    action: site.node.id,
    compensated: facts.step,
    compensator: NO_UNDO,
    ...branchOf(site),
    input: {},
    status: CompensationEntryStatus.Committed,
    effects,
    ...(site.failure === undefined ? {} : { isFailedStep: true as const }),
  };
}

/** The entry an undoable action's success opens, or its failure after an effect leaves (#1621); none for an action without `compensateWith`. */
function opened(site: VisitCompensationSite, facts: VisitFacts): CompensationEntry | undefined {
  const undoable = undoOf(site.node.component);
  if (undoable === undefined) return madeWithoutUndo(site, facts);
  const isFailed = site.failure !== undefined;
  // a failure that left no effect behind is no entry's (a certain one takes its note back)
  if (isFailed && effectsOfStep(site.frame.step).length === 0) return undefined;
  const { action: declaration, compensator } = undoable;
  const committer = actionDeclarationOf(declaration.options.committedBy)?.options.name;
  return {
    key: facts.step.idempotencyKey,
    executionId: facts.executionId,
    sequence: sequenceOf(site, facts.tree),
    action: site.node.id,
    compensated: facts.step,
    compensator: compensator.options.name,
    ...(committer === undefined ? {} : { committer }),
    ...branchOf(site),
    input: snapshotFor(compensator, scopeAfter(site, declaration)),
    // a failed step is not undone on its own (#1621): its entry only tells a side path whose its effects are
    status: isFailed ? CompensationEntryStatus.Committed : CompensationEntryStatus.Open,
    ...noted(site.frame.step),
    ...(isFailed ? { isFailedStep: true as const } : {}),
  };
}

/** The entry of a visit that ran outside its graph (#1843). */
export const openedBy = (site: VisitCompensationSite): CompensationEntry | undefined =>
  opened(site, factsOf(site));

/** The undo a side path ran, as its entry records it: the visit is the undo action's own. */
function sidePathUndo(
  site: VisitCompensationSite,
  facts: VisitFacts,
  entry: CompensationEntry,
): CompensationRecord {
  const isFailed = site.failure !== undefined;
  return {
    compensated: entry.compensated,
    compensator: facts.step.component,
    reason: CompensationReason.SidePath,
    status: isFailed ? CompensationStatus.Failed : CompensationStatus.Compensated,
    ...(isFailed ? { error: errorRecordOf(site.failure) } : {}),
    startedAt: site.startedAt.toISOString(),
    endedAt: site.endedAt.toISOString(),
  };
}

const withStatus = (
  entry: CompensationEntry,
  status: CompensationEntryStatus,
): CompensationEntry => ({
  ...entry,
  status,
});

/** The entry an undo action's visit ran for (#1621): the one its values named; none when it was skipped. */
function undoneBy(site: VisitCompensationSite): CompensationEntry | undefined {
  const about = lookedAtBy(site.frame.step);
  return site.entries.find((entry) => entry.key === about?.ranFor);
}

/** What an undo action's visit writes: the entry it ran for, closed — or settled, a failed step's —, the ones it was skipped for. */
function undoneEntries(
  site: VisitCompensationSite,
  facts: VisitFacts,
): readonly CompensationEntry[] {
  const skipped = lookedAtBy(site.frame.step)?.skipped;
  if (skipped !== undefined)
    return skippedEntries(
      site.entries.filter((entry) => skipped.keys.has(entry.key)),
      skipped.effects,
    );
  const undone = undoneBy(site);
  if (undone === undefined) return [];
  if (undone.status !== CompensationEntryStatus.Open) return [{ ...undone, isUndoSettled: true }];
  const undo = sidePathUndo(site, facts, undone);
  return [{ ...withStatus(undone, CompensationEntryStatus.Closed), undo }];
}

/** What an action's visit closes: the entry it undoes, the entries it commits. */
function closedByAction(
  site: VisitCompensationSite,
  facts: VisitFacts,
  open: readonly CompensationEntry[],
): CompensationEntry[] {
  const { id } = site.node;
  // a committer or an undo of this workflow's own: a child's moved entry is no node's here (#1281b)
  const own = open.filter(isOwnEntry);
  const closed = [...undoneEntries(site, facts)];
  if (site.failure !== undefined) return closed;
  const committed = own
    .filter((entry) => entry.committer === id && !closed.some((one) => one.key === entry.key))
    .map((entry) => withStatus(entry, CompensationEntryStatus.Committed));
  return [...closed, ...committed];
}

/** The entries a visit writes: opened, committed or closed; mirrored in the registry. */
export function entriesOfVisit(site: VisitCompensationSite): readonly CompensationEntry[] {
  const facts = factsOf(site);
  const open = site.entries
    .filter((entry) => entry.status === CompensationEntryStatus.Open)
    .sort((first, second) => first.sequence - second.sequence);
  const written: CompensationEntry[] = [];
  const { parent } = site.frame.execution;
  if (site.node.kind === ComponentKind.WorkflowFinish && parent !== undefined) {
    // a child's finish commits nothing (#1281b): its open entries move up to its parent, in the
    // finish's own write — the parent commits or undoes them
    const held = open.filter((entry) => holderOf(entry) === facts.executionId);
    const moving = withKeptOwners(held, site.entries);
    written.push(...movedToParent(moving, parent.execution.executionId));
  } else if (site.node.kind === ComponentKind.WorkflowFinish) {
    const commits = open.filter((entry) => entry.committer === undefined);
    written.push(...commits.map((entry) => withStatus(entry, CompensationEntryStatus.Committed)));
  } else {
    written.push(...closedByAction(site, facts, open));
    const entry = opened(site, facts);
    if (entry !== undefined) written.push(entry);
  }
  const scopeKey = site.frame.execution.lease?.scopeKey;
  if (written.length > 0) site.parts?.registry.write(facts.tree, written, scopeKey);
  return written;
}
