import { ExecutionLeaseLostError } from "../app/lease-lost.js";
import { AGBossError } from "../core/errors.js";
import { ExecutionRecordStatus } from "../infrastructure/execution-record-status.js";
import type { TurnOutcome } from "../turns/index.js";
import { isHandedOver } from "../app/handed-over-error.js";
import { underFinishingLease } from "./ended-record.js";
import type { FinishContext } from "./execute.js";

/**
 * Why a finish was refused: the stop or cancel that stands. One that cannot be read, or is gone since, is
 * a hand-over, never a failure: a failure would undo what a stop leaves as it is (#1152).
 */
async function refusedFinishOf<TName extends string>(ctx: FinishContext<TName>): Promise<Error> {
  const handedOver = (cause: unknown) =>
    new ExecutionLeaseLostError({ rootExecutionId: ctx.runId, cause });
  try {
    return (
      (await ctx.deps.compensation?.interrupted?.()) ??
      handedOver(
        new AGBossError(
          `execution ${ctx.runId} is being stopped or cancelled: its finish is not recorded over the request`,
        ),
      )
    );
  } catch (error) {
    return handedOver(error);
  }
}

/** Whether the record says that this finish was written; a store that does not answer leaves the tree to the next holder. */
async function isFinishRecorded<TName extends string>(
  ctx: FinishContext<TName>,
  turnId: string,
): Promise<boolean> {
  try {
    const [record] = await ctx.deps.turns.byIds([turnId]);
    return record?.status === ExecutionRecordStatus.Answered;
  } catch (cause) {
    throw new ExecutionLeaseLostError({ rootExecutionId: ctx.runId, cause });
  }
}

/**
 * The finish written, `false` when it was refused. A write may land and still reject (a connection lost after its commit,
 * #1850): it is asked once more, which is refused over a finish that landed, and the record says which it was. Only a finish
 * that is known not to be recorded fails the run: its failure undoes what the finish would have kept.
 */
async function isFinishWritten<TName extends string>(
  ctx: FinishContext<TName>,
  turnId: string,
  outcome: TurnOutcome,
): Promise<boolean> {
  const { turns, lease } = ctx.deps;
  const write = () =>
    underFinishingLease(lease, ctx.runId, (own) =>
      turns.completeUnlessInterrupted(turnId, outcome, undefined, own),
    );
  try {
    return await write();
  } catch (error) {
    if (isHandedOver(error)) throw error;
    const again = await write().catch(() => undefined);
    if (again === true || (await isFinishRecorded(ctx, turnId))) return true;
    if (again === false) return false;
    throw error;
  }
}

/**
 * The Turn written: a new one, a paused one completed, or a finish written only while no stop or
 * cancel is under way (#1341b) — the look before it is not
 * enough — a remote `app.cancel` may mark the tree between that look and this write —, so the write
 * reads the mark's history row in its own transaction and refuses over it; the run then ends as
 * that mark, never `answered` beside a cancel that answered `cancelled: true`. A holder that lost the tree is refused by the
 * same write (#1850) and hands over.
 */
export async function writtenTurnOf<TName extends string>(
  ctx: FinishContext<TName>,
  outcome: TurnOutcome,
  turn: { readonly existingTurnId: string | undefined; readonly paused: boolean },
): Promise<string> {
  const { existingTurnId: turnId, paused } = turn;
  if (turnId === undefined) return (await ctx.deps.turns.append({ ...ctx.base, ...outcome })).id;
  if (paused) return restedTurnOf(ctx, turnId, outcome);
  if (await isFinishWritten(ctx, turnId, outcome)) return turnId;
  throw await refusedFinishOf(ctx);
}

const AT_REST_OVER = [
  ExecutionRecordStatus.Running,
  ExecutionRecordStatus.Paused,
  ExecutionRecordStatus.Running,
];

/**
 * The rest of a run, written only over a record that is still at work (#1152): a holder that came late — its lease ran out, the
 * tree was ended by another — hands over, and never sets an ended tree back to `paused`. `running` is asked for twice: an answer
 * recorded elsewhere may move a `paused` record to `running` between the two questions.
 */
async function restedTurnOf<TName extends string>(
  ctx: FinishContext<TName>,
  turnId: string,
  outcome: TurnOutcome,
): Promise<string> {
  ctx.deps.lease?.assertHeld();
  for (const status of AT_REST_OVER)
    if (await ctx.deps.turns.completeIfStatus(turnId, status, outcome)) return turnId;
  throw new ExecutionLeaseLostError({
    rootExecutionId: ctx.runId,
    cause: new AGBossError(
      `execution ${ctx.runId} ended meanwhile: its pause is not recorded over its end`,
    ),
  });
}

/** The look before the write; one that fails is no answer, and the write itself refuses over a mark. */
export const standingInterruptOf = async <TName extends string>(
  ctx: FinishContext<TName>,
): Promise<Error | undefined> => {
  // prettier-ignore
  try {
    const compensation = ctx.deps.compensation;
    if (compensation === undefined) return undefined;
    // Stryker disable next-line OptionalChaining: equivalent: a TypeError when interrupted is undefined is caught below and returns undefined
    return await compensation.interrupted?.();
  }
  // Stryker disable next-line BlockStatement: equivalent: an empty catch leaves the function with `undefined`, as its return does
  catch {
    return undefined;
  }
};
