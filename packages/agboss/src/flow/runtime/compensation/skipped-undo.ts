import { RunnableLambda, type RunnableConfig } from "../../../langchain-adapter/runnables.js";
import type { GraphDeps } from "../../../graph/deps.js";
import type { ExecutionTree } from "../../../infrastructure/execution-tree.repository.js";
import { SILENT_LOG } from "../../../infrastructure/logger.js";
import { ExecutionContextUnavailableError } from "../../context/errors.js";
import type { CompensationEntry } from "../../compensation.js";
import type { StepDescriptor } from "../../context/execution-context.js";
import { currentFrame, type Frame } from "../../context/frame.js";
import type { RuntimeNode } from "../graph-model.js";
import type { NodeOutcome } from "../node-runner.js";
import type { ExecutionStateType } from "../state.js";
import type { UndoSkippedRecord } from "../step-records.js";
import { mixedText, type MixedEffects } from "./foreign-effects.js";
import { treeOfFrame } from "./held-entries.js";
import { assertNoneMixed } from "./mixed-steps.js";
import { assertOutputNotNeeded } from "./output-needed.js";
import { keptAsLeft, leftEntryOf } from "./undo-left.js";
import { heldForPerson } from "./undo-person.js";
import { fallsWith, isForPerson, undoChoiceOf, type UndoChoice } from "./undo-choice.js";
import { undoVerdictOf } from "./undo-verdict.js";

/**
 * An undo action that is a node of the flow (#1621), as on the `.onError` side path `agboss check` asks for. The rule is the
 * automatic undo's: what another execution made, or another step has begun to undo, is not this one's to undo. A node that would undo only such effects is
 * skipped — recorded with its reason in the step's record, the trace and the log — and the flow goes on along its next edge.
 * One that would undo own effects with them, or effects whose maker is not known, holds the tree; the person who lifts the
 * hold has undone the own ones by hand, so the node is skipped then too. A skipped node gives no value: a node further on that
 * needs one holds the tree here, before anything runs.
 */

/** A visit of an undo action, before the action runs. */
export interface UndoVisit {
  readonly node: RuntimeNode;
  readonly deps: GraphDeps<string>;
  readonly state: ExecutionStateType;
  readonly config: RunnableConfig | undefined;
}

/** What a visit of an undo action did: the entry it ran for, or the ones it was skipped for and why. */
export interface LookedAt {
  readonly ranFor?: string;
  readonly skipped?: { readonly keys: ReadonlySet<string>; readonly effects: MixedEffects };
}

const looked = new WeakMap<StepDescriptor, LookedAt>();

/** What the step's visit did; `undefined` for a step that undoes nothing the execution did. */
export const lookedAtBy = (step: StepDescriptor): LookedAt | undefined => looked.get(step);

const traceEntry = RunnableLambda.from((trace: UndoSkippedRecord) => trace);

/** Tells of the skip: a trace entry under the node, and a line of the log. */
async function told(visit: UndoVisit, record: UndoSkippedRecord, tree: ExecutionTree) {
  const { node, deps, state, config } = visit;
  await traceEntry.invoke(record, {
    callbacks: config?.callbacks,
    tags: config?.tags,
    metadata: config?.metadata,
    runName: "undo skipped",
  });
  const text = `${node.id} did not run: it would undo what another execution did (${mixedText(record)})`;
  const subject = { executionId: state.runId, tenantId: tree.tenantId };
  (deps.compensation?.log ?? SILENT_LOG).warn("compensation.undo-skipped", text, subject);
}

/** What the visit is about, the frame it runs in and its tree. */
interface Asked extends UndoChoice {
  readonly frame: Frame;
  readonly tree: ExecutionTree;
}

/** The entries a visit does not run for, and whose their effects are. */
interface NotRun {
  readonly entries: readonly CompensationEntry[];
  readonly effects: MixedEffects;
}

/** What the stores say of an undo whose step has no effect known to be another's. */
async function askedOf(
  { deps, state, node }: UndoVisit,
  asked: Asked,
): Promise<NotRun | undefined> {
  const { about, frame, tree } = asked;
  const parts = deps.compensation;
  const { effects } = about;
  if (parts?.effects === undefined || effects === undefined) return undefined;
  const known = await leftEntryOf({ tree, parts }, about);
  const { left, skipped } =
    known === undefined
      ? await undoVerdictOf({
          ...{ stores: parts.effects, frame, entry: about, effects, compensator: node.id },
          // Stryker disable next-line ArrowFunction: equivalent: undoVerdictOf awaits isWholeRoot and only checks truthiness (false and undefined are both falsy)
          isWholeRoot: () => Promise.resolve(false),
          isEnding: false,
          covers: fallsWith(asked, state.compensations),
          entries: () => state.compensations,
        })
      : { left: undefined };
  if (skipped !== undefined) return { entries: [about], effects: { own: [], ...skipped } };
  const mixed =
    known ?? (left === undefined ? undefined : await keptAsLeft({ tree, parts }, about, left));
  if (mixed === undefined) return undefined;
  await assertNoneMixed({ tree, parts }, [mixed]);
  return { entries: [about], effects: mixed.foreign };
}

/** What the node must be skipped for; `undefined`: it runs, and its effects are marked as undone. */
async function notToRun(visit: UndoVisit, asked: Asked): Promise<NotRun | undefined> {
  const { entries, notOwn } = asked;
  if (notOwn === undefined) return askedOf(visit, asked);
  if (isForPerson(asked))
    await heldForPerson(asked, {
      ...{ frame: asked.frame, tree: asked.tree, parts: visit.deps.compensation },
      all: visit.state.compensations,
    });
  return { entries, effects: notOwn };
}

/** The visit's outcome when its undo action must not run; `undefined`: it runs. Throws to hold the tree. */
export async function undoSkippedAt(visit: UndoVisit): Promise<NodeOutcome | undefined> {
  const { node, deps, state } = visit;
  const frame = currentFrame();
  if (frame === undefined)
    throw ExecutionContextUnavailableError.outside({ consumer: node.id, field: "step" });
  const choice = undoChoiceOf(state.compensations, node.id, state.scope);
  if (choice === undefined) return undefined;
  const tree = treeOfFrame(frame);
  const found = await notToRun(visit, { ...choice, frame, tree });
  if (found === undefined) {
    looked.set(frame.step, { ranFor: choice.about.key });
    return undefined;
  }
  assertOutputNotNeeded(deps.graph, node, state.scope);
  const { effects } = found;
  looked.set(frame.step, {
    skipped: { keys: new Set(found.entries.map((entry) => entry.key)), effects },
  });
  const undoSkipped: UndoSkippedRecord = { compensated: choice.about.compensated, ...effects };
  await told(visit, undoSkipped, tree);
  return { read: [], undoSkipped };
}
