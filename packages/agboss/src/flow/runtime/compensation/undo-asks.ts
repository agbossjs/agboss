import { handedOverOf, recordedHandOver } from "../../../app/handed-over.js";
import { HandOverSite } from "../../../infrastructure/execution-audit-log.repository.js";
import type { CompensationEntry } from "../../compensation.js";
import type { FrameSpec } from "../../context/frame.js";
import { isAllForeign, type MixedEffects } from "./foreign-effects.js";
import type { UndoSite } from "./undo.js";
import type { EffectStores } from "./undo-marks.js";
import { markedAsLeft, undoVerdictOf, type UndoVerdict } from "./undo-verdict.js";

/** What an automatic undo asks the stores before it runs (#1621). */

/** What an undo needs besides its site to know whose effects it would undo (#1621). */
export interface UndoAsks {
  readonly stores?: EffectStores | undefined;
  readonly isWholeRoot: () => Promise<boolean>;
  /** Whether the entry's own execution ends with the undo: none of its visits stands after it. */
  readonly isEnding: boolean;
  /** Whether the undo it is part of undoes that entry too. */
  readonly covers: (entry: CompensationEntry) => boolean;
  readonly entries: () => readonly CompensationEntry[];
  /** The entry is left to a person already: its effects are marked so, and nothing runs. */
  readonly isLeft: boolean;
}

/** An undo that did not run and is left to a person: whose the effects of its step are; none when that is known already. */
export interface LeftUndone {
  readonly left: MixedEffects | undefined;
}

/** Asks the stores whether the undo may run (#1621); a store that refuses the lease is a hand-over, any other error is thrown on. */
export async function askedFor(
  { site, frame, entry }: { site: UndoSite; frame: FrameSpec; entry: CompensationEntry },
  asks: UndoAsks,
): Promise<UndoVerdict> {
  const { effects, compensator, foreign } = entry;
  // what another execution did is not this one's to undo: no store has to be asked
  if (isAllForeign(foreign)) return { skipped: { otherSteps: [], others: foreign.others } };
  const { stores } = asks;
  if (stores === undefined || effects === undefined) return {};
  const at = { stores, frame, entry };
  try {
    if (!asks.isLeft) return await undoVerdictOf({ ...at, ...asks, stores, effects, compensator });
    await markedAsLeft({ ...at, entries: asks.entries() }, effects);
    return {};
  } catch (error) {
    const handedOver = handedOverOf(error, site.execution.signal);
    if (handedOver === undefined) throw error;
    throw recordedHandOver(handedOver, HandOverSite.Compensation, frame);
  }
}
