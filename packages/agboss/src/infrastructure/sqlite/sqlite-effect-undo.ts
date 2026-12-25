import type { DatabaseSync } from "node:sqlite";
import type { EffectKey } from "../effect-key.js";
import {
  assertBusinessKeyed,
  Reliance,
  relianceOn,
  reliantOf,
  UndoMark,
  undoMarkOn,
  type EffectReliance,
  type FoundForUndo,
  type RelianceRequest,
  type UndoMarkAnswer,
  type UndoMarkRequest,
} from "../effect-undo.js";
import type { IdempotencyRunOutcome } from "../fenced-effect.repository.js";
import type { OutboundCallReliance } from "../outbound-call-record.js";
import { OutboundCallStatus } from "../outbound-call-status.js";
import { oneRowChanged } from "./sqlite-connection.js";
import { replayOfRow, storedEffectIn, storedRowOf } from "./sqlite-fenced-effect-replay.js";
import { recordFound, ROW, type FoundCall } from "./sqlite-outbound-call-schema.js";
import type { SqliteEffectTable } from "./sqlite-undo-columns.js";

/**
 * The undo mark and the note of who relies on an effect (#1621) on the SQLite file: three columns of `outbound_calls` and of
 * `fenced_effect_business_results`, written here only, inside the caller's fenced `BEGIN IMMEDIATE` transaction.
 */

/** A row the rules are asked about, and where it is. */
interface Found extends FoundForUndo {
  readonly table: SqliteEffectTable;
  readonly rowId: number;
  readonly isCleared: boolean;
}

function markedOn(
  database: DatabaseSync,
  key: EffectKey,
  request: UndoMarkRequest,
  found: Found | undefined,
): UndoMarkAnswer {
  if (found === undefined) return { mark: UndoMark.Missing };
  const { answer, facts } = undoMarkOn(key, request, found);
  if (facts !== undefined) {
    const { changes } = database
      .prepare(`UPDATE ${found.table} SET undo_state = ?, undo_begun_by = ? WHERE rowid = ?`)
      .run(facts.undoState ?? null, facts.undoBegunBy ?? null, found.rowId);
    oneRowChanged(changes);
  }
  return answer;
}

/** Whether the key's execution may rely on the row; the note is written. */
function isReliedOn(
  database: DatabaseSync,
  key: EffectKey,
  request: RelianceRequest,
  found: Found,
): boolean {
  const { isGiven, reliedBy } = relianceOn(reliantOf(key), found, request);
  if (reliedBy !== undefined) {
    const { changes } = database
      .prepare(`UPDATE ${found.table} SET relied_by = ? WHERE rowid = ?`)
      .run(JSON.stringify(reliedBy), found.rowId);
    oneRowChanged(changes);
  }
  return isGiven;
}

/** The key's intent as the rules read it. */
const callOf = (call: FoundCall | undefined): Found | undefined =>
  call === undefined
    ? undefined
    : {
        table: "outbound_calls",
        rowId: call[ROW],
        maker: call.attemptOwner,
        isPending: call.status === OutboundCallStatus.Pending,
        isCleared: call.request === "",
        undoState: call.undoState,
        undoBegunBy: call.undoBegunBy,
        reliedBy: call.reliedBy,
      };

export function markedCall(
  database: DatabaseSync,
  key: EffectKey,
  request: UndoMarkRequest,
): UndoMarkAnswer {
  assertBusinessKeyed(key);
  return markedOn(database, key, request, callOf(recordFound(database, key)));
}

/** `readAt`: the store's time, as every read by key gives it. */
export function reliedCall(
  database: DatabaseSync,
  key: EffectKey,
  request: RelianceRequest,
  readAt: string,
): OutboundCallReliance {
  assertBusinessKeyed(key);
  const found = callOf(recordFound(database, key));
  if (found === undefined) return { reliance: Reliance.Missing };
  if (!isReliedOn(database, key, request, found)) return { reliance: Reliance.Undone };
  // read again: with the note
  const record = recordFound(database, key);
  return record === undefined
    ? { reliance: Reliance.Missing }
    : { reliance: Reliance.Relied, record: { ...structuredClone(record), readAt } };
}

/** The key's stored result as the rules read it. */
function effectOf(key: EffectKey, row: unknown): Found | undefined {
  if (row === undefined) return undefined;
  const { rowId, makerId, result, undoState, undoBegunBy, reliedBy } = storedEffectIn(key, row);
  return {
    table: "fenced_effect_business_results",
    rowId,
    maker: makerId,
    isCleared: result === "",
    undoState,
    undoBegunBy,
    reliedBy,
  };
}

export function markedEffect(
  database: DatabaseSync,
  key: EffectKey,
  request: UndoMarkRequest,
): UndoMarkAnswer {
  assertBusinessKeyed(key);
  return markedOn(database, key, request, effectOf(key, storedRowOf(database, key)));
}

export function reliedEffect(
  database: DatabaseSync,
  key: EffectKey,
  request: RelianceRequest,
): EffectReliance<IdempotencyRunOutcome<unknown>> {
  assertBusinessKeyed(key);
  const row = storedRowOf(database, key);
  const found = effectOf(key, row);
  if (found === undefined) return { reliance: Reliance.Missing };
  if (!isReliedOn(database, key, request, found)) return { reliance: Reliance.Undone };
  return { reliance: Reliance.Relied, record: replayOfRow(key, row) };
}
