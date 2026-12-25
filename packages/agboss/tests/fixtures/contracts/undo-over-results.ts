import {
  assertBusinessKeyed,
  Reliance,
  relianceOn,
  reliantOf,
  UndoMark,
  undoMarkOn,
  type EffectReliance,
  type EffectUndoFacts,
  type RelianceRequest,
  type UndoMarkAnswer,
  type UndoMarkRequest,
} from "../../../src/infrastructure/effect-undo.js";
import { storedOriginOf } from "../../../src/infrastructure/fenced-effect-key.js";
import { replayWriterOf } from "../../../src/infrastructure/fenced-effect-writer.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
  type IdempotencyRunOutcome,
} from "../../../src/infrastructure/fenced-effect.repository.js";
import { effectKeyForTesting } from "../../../src/testing/contracts/effect-key.js";
import { stepIdentityOf } from "../../../src/infrastructure/step-rows.js";

/** The undo mark and the reliance of the broken fenced-effect stores (#1621): right, over their own results — the rule each breaks is another. */

interface Kept extends EffectUndoFacts {
  readonly result: string;
  readonly token: number;
  readonly fingerprint?: string;
  readonly origin?: unknown;
}

/** Where the result of `key` is: under its digest, or while the secret is replaced under the other one. */
function rowOf(results: ReadonlyMap<string, unknown>, key: EffectKey): string {
  assertBusinessKeyed(key);
  const { previousBusinessKey } = key;
  const row = stepIdentityOf(key);
  if (results.has(row) || previousBusinessKey === undefined) return row;
  const previous = stepIdentityOf(effectKeyForTesting(key, { businessKey: previousBusinessKey }));
  return results.has(previous) ? previous : row;
}

export function markedOver<TKept extends Kept>(
  results: Map<string, TKept>,
  key: EffectKey,
  request: UndoMarkRequest,
): UndoMarkAnswer {
  const row = rowOf(results, key);
  const kept = results.get(row);
  if (kept === undefined) return { mark: UndoMark.Missing };
  const maker = storedOriginOf(kept.origin)?.executionId;
  const { answer, facts } = undoMarkOn(key, request, { ...kept, maker });
  if (facts !== undefined) results.set(row, { ...kept, ...facts });
  return answer;
}

export function reliedOver<TKept extends Kept>(
  results: Map<string, TKept>,
  key: EffectKey,
  request: RelianceRequest,
): EffectReliance<IdempotencyRunOutcome<unknown>> {
  const row = rowOf(results, key);
  const kept = results.get(row);
  if (kept === undefined) return { reliance: Reliance.Missing };
  const { isGiven, reliedBy } = relianceOn(
    reliantOf(key),
    { ...kept, isCleared: kept.result === "" },
    request,
  );
  if (!isGiven) return { reliance: Reliance.Undone };
  if (reliedBy !== undefined) results.set(row, { ...kept, reliedBy });
  return {
    reliance: Reliance.Relied,
    record: {
      status: IdempotencyRunStatus.Replayed,
      result: JSON.parse(kept.result) as unknown,
      token: kept.token,
      ...replayWriterOf(key, kept),
    },
  };
}
