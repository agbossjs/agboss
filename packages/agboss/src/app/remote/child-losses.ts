import type { KeptEffect, UnknownEffect } from "../../flow/runtime/compensation/unknown-effects.js";
import type { decodedRun } from "../../flow/runtime/remote/remote-child-run.js";
import type {
  ChildExecutionQueueRepository,
  QueuedChildExecution,
} from "../../infrastructure/child-execution-queue.repository.js";
import type {
  ExecutionTree,
  ExecutionTreeRepository,
  ExecutionTreeValue,
} from "../../infrastructure/execution-tree.repository.js";
import { withCallsTold } from "../compensation/calls-told.js";
import type { ChildRegistry } from "./child-registry.js";
import { childEffectsOf, type ChildEffects, type EffectUnderWay } from "./effects-under-way.js";

/**
 * The losses of a tree's children (#1850): that a worker was lost is told once, by the take of the child's lease after it, so
 * the take itself writes down which undoable steps were under way. Every holder after it releases the lease as usual. What was
 * under way is no unknown effect yet: the next worker runs the step again under its key, and its success opens the entry the
 * undo needs. A step of a loss that has none when the tree ends is one nobody can tell the outcome of.
 */

/** What reads a child's checkpoint and keeps its losses. */
export interface LossParts {
  readonly queue: Pick<ChildExecutionQueueRepository, "findAllByTenantIdAndRootExecutionId">;
  readonly trees: ExecutionTreeRepository;
  readonly registry: Pick<ChildRegistry, "depsOf">;
  readonly serde: Parameters<typeof decodedRun>[0];
}

/** The steps one loss names; a child that lost more is named itself. */
const STEPS_MAX = 50;

/** The key of a step known not to have taken effect in the runs of it that were lost, `run` in number: one lost after that is not settled. */
const settledKeyOf = (place: string, run: number): string =>
  `@agboss/loss-settled:${place}/${String(run)}`;

const lossKeyOf = (childExecutionId: string, place: number): string =>
  `@agboss/child-lost:${childExecutionId}/${String(place)}`;

/** The run a loss is of: a queued child's, or a root's own. */
export type LostRun = Pick<
  QueuedChildExecution,
  "tenantId" | "rootExecutionId" | "executionId" | "workflow"
>;

const treeOfRow = ({ tenantId, rootExecutionId }: LostRun) => ({
  tenantId,
  rootExecutionId,
});

/** The executions of the child's tree that have a queue row. */
async function queuedOf(
  { queue }: LossParts,
  { tenantId, rootExecutionId }: QueuedChildExecution,
): Promise<ReadonlySet<string>> {
  const rows = await queue.findAllByTenantIdAndRootExecutionId(tenantId, rootExecutionId);
  return new Set(rows.map((row) => row.executionId));
}

async function lossesOf(
  trees: ExecutionTreeRepository,
  row: LostRun,
): Promise<readonly ExecutionTreeValue[]> {
  const losses: ExecutionTreeValue[] = [];
  for (;;) {
    const key = lossKeyOf(row.executionId, losses.length);
    const loss = await trees.findByIdInTree(treeOfRow(row), key);
    if (loss === undefined) return losses;
    losses.push(loss);
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** One step a loss names; `undefined`: no step that can be told from another. */
function stepIn(step: unknown): EffectUnderWay | undefined {
  if (!isRecord(step)) return undefined;
  const { place, name, executionId, step: at, hasCalled } = step;
  if (typeof place !== "string" || typeof name !== "string" || typeof executionId !== "string")
    return undefined;
  return {
    ...{ place, ...(hasCalled === true ? { hasCalled } : {}) },
    effect: { name, executionId, ...(typeof at === "string" ? { step: at } : {}) },
  };
}

/** The steps a loss names; `undefined`: they could not be read, so any step may be meant. */
function stepsIn(loss: ExecutionTreeValue): readonly EffectUnderWay[] | undefined {
  if (!Array.isArray(loss)) return undefined;
  const steps = loss.map(stepIn).filter((step) => step !== undefined);
  return steps.length === loss.length ? steps : undefined;
}

/** The undoable steps a child's live worker has under way, for whoever is told of the wait: none when they cannot be read. */
export async function effectsNowOf(
  parts: LossParts,
  row: QueuedChildExecution,
): Promise<readonly UnknownEffect[]> {
  const queued = await queuedOf(parts, row).catch(() => new Set<string>());
  const found = await childEffectsOf(parts, row, queued);
  return (found?.underWay ?? [])
    .slice(0, STEPS_MAX)
    .map(({ effect: { name, executionId } }) => ({ name, executionId }));
}

/**
 * Writes down what a child's lost worker had under way: before anything else is done under the lease just taken. `isUnreadable`: too many
 * processes died reading the child (#1878), so it is not read again, and the loss is one of any step.
 */
export async function lossKept(
  parts: LossParts,
  row: QueuedChildExecution,
  isUnreadable: boolean,
): Promise<void> {
  if (isUnreadable) return runLossKept(parts.trees, row, undefined);
  const found = await childEffectsOf(parts, row, await queuedOf(parts, row));
  const { outboundCalls } = parts.registry.depsOf(row.workflow)?.compensation ?? {};
  const underWay = await withCallsTold({ outboundCalls }, treeOfRow(row), found?.underWay ?? []);
  await runLossKept(parts.trees, row, found && { ...found, underWay });
}

/** Writes down what the lost holder of a run had under way, by what its checkpoint says (`undefined`: it cannot be read). */
export async function runLossKept(
  trees: ExecutionTreeRepository,
  row: LostRun,
  found: ChildEffects | undefined,
): Promise<void> {
  const underWay = found?.underWay;
  if (underWay?.length === 0) return;
  const isNamed = underWay !== undefined && underWay.length <= STEPS_MAX;
  const loss = isNamed
    ? underWay.map(
        ({ place, hasCalled, effect: { name, executionId = row.executionId, step } }) => ({
          ...{ place, name, executionId },
          ...(hasCalled === undefined ? {} : { hasCalled }),
          ...(step === undefined ? {} : { step }),
        }),
      )
    : true;
  const tree = treeOfRow(row);
  for (;;) {
    const { length } = await lossesOf(trees, row);
    if (await trees.saveIfAbsentInTree(tree, lossKeyOf(row.executionId, length), loss)) return;
  }
}

/** The undoable steps of the child's losses that no worker after them brought to a success. */
export const lostEffectsOf = (
  parts: LossParts,
  row: QueuedChildExecution,
): Promise<readonly KeptEffect[]> =>
  runLostEffectsOf(parts.trees, row, async () =>
    childEffectsOf(parts, row, await queuedOf(parts, row)),
  );

/** The undoable steps of a run's losses that no holder after them brought to a success; `read` is asked only after a loss. */
export async function runLostEffectsOf(
  trees: ExecutionTreeRepository,
  row: LostRun,
  read: () => Promise<Pick<ChildEffects, "succeeded"> | undefined>,
): Promise<readonly KeptEffect[]> {
  const losses = (await lossesOf(trees, row)).map(stepsIn);
  if (losses.length === 0) return [];
  // a loss nobody could read may be of any step: the child is named by its workflow, beside the steps that are known
  const unread = losses.filter((loss) => loss === undefined).length;
  const whole = { name: row.workflow, executionId: row.executionId, run: unread };
  const steps = new Map(losses.flatMap((loss) => loss ?? []).map((step) => [step.place, step]));
  const found = await read();
  const open: KeptEffect[] = [];
  for (const { place, effect } of steps.values()) {
    const run = lossesAt(losses, place).length;
    if (found?.succeeded.has(place) !== true && !(await isSettled(trees, row, place, run)))
      open.push({ ...effect, run });
  }
  return unread === 0 ? open : [whole, ...open];
}

const isSettled = async (
  trees: ExecutionTreeRepository,
  row: LostRun,
  place: string,
  run: number,
): Promise<boolean> =>
  (await trees.findByIdInTree(treeOfRow(row), settledKeyOf(place, run))) !== undefined;

const isAt =
  (place: string) =>
  (step: EffectUnderWay): boolean =>
    step.place === place;

type LossSteps = readonly EffectUnderWay[] | undefined;

/** The losses the step at `place` may have been under way in: one nobody could read may be of any step. */
const lossesAt = (losses: readonly LossSteps[], place: string): readonly LossSteps[] =>
  losses.filter((steps) => steps?.some(isAt(place)) ?? true);

/** What the losses of a holder say of the step at `place`. */
export interface LossAt {
  /** How many there were: the number of the last one. */
  readonly run: number;
  /**
   * There was one, and that run had recorded a call: how the step's calls ended says what it did. After a second loss nobody
   * can tell which of the runs a call is of, and a loss nobody could read may be of any step.
   */
  readonly isToldByCalls: boolean;
}

/** Whether a holder of `holderId`'s lease, the root's or a queued child's, was lost while it ran the step at `place`, or may have been; `undefined`: none was. */
export async function lossAt(
  trees: ExecutionTreeRepository,
  { tenantId, rootExecutionId }: ExecutionTree,
  holderId: string,
  place: string,
): Promise<LossAt | undefined> {
  // Stryker disable next-line StringLiteral: equivalent: lossesOf only reads tenantId, rootExecutionId and executionId
  const holder = { tenantId, rootExecutionId, executionId: holderId, workflow: "" };
  const found = lossesAt((await lossesOf(trees, holder)).map(stepsIn), place);
  if (found.length === 0) return undefined;
  const isToldByCalls = found.length === 1 && found[0]?.find(isAt(place))?.hasCalled === true;
  return { run: found.length, isToldByCalls };
}

/** The records say that the lost run of the step at `place`, its loss number `run`, took no effect: nothing is unknown of it. */
export async function settleLoss(
  trees: ExecutionTreeRepository,
  tree: ExecutionTree,
  place: string,
  run: number,
): Promise<void> {
  await trees.saveIfAbsentInTree(tree, settledKeyOf(place, run), true);
}
