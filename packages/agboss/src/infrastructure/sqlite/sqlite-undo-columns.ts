import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readStoredRow } from "../../core/stored-json.js";
import { EffectUndoState, type EffectUndoFacts } from "../effect-undo.js";
import { parsedStoredJson } from "../stored-step.js";

/** The three columns a row keeps of its undo (#1621): read here, written in `sqlite-effect-undo.ts`. */

/** The tables that have them. */
export type SqliteEffectTable = "outbound_calls" | "fenced_effect_business_results";

const UndoRow = z.object({
  undo_state: z.enum(EffectUndoState).nullish(),
  undo_begun_by: z.string().nullish(),
  relied_by: z.string().nullish(),
});

const counted = z.number().int().positive().optional();

const ReliantVisitText = z.object({
  nodeId: z.string(),
  visitNumber: z.number().int(),
  itemIndex: z.number().int().optional(),
});

const ReliedByText = z.object({
  executions: z.array(z.object({ executionId: z.string(), rootExecutionId: z.string() })),
  unlistedReliances: counted,
  visits: z.array(ReliantVisitText).optional(),
  unlistedVisits: counted,
});

/** What the row keeps; a value that is none of ours is `StoreError.UnreadableRecord`, never taken for no mark. */
export function undoFactsIn(row: unknown): EffectUndoFacts {
  const what = "effect undo mark";
  const stored = readStoredRow({ what, row, schema: UndoRow });
  const { undo_state: undoState, undo_begun_by: undoBegunBy, relied_by: text } = stored;
  return {
    ...(typeof undoState === "string" ? { undoState } : {}),
    ...(typeof undoBegunBy === "string" ? { undoBegunBy } : {}),
    ...(typeof text === "string"
      ? { reliedBy: parsedStoredJson({ what, text, schema: ReliedByText }) }
      : {}),
  };
}

/** A record without what it carries: no request, result, failure's text, nor who settled it and why (#1471, #1621). */
export const CALL_WITHOUT_PAYLOAD = `CASE WHEN NOT json_valid(record) THEN '{}' WHEN json_type(record, '$.failure') IS NULL
    THEN json_set(json_remove(record, '$.result', '$.settlement.actor', '$.settlement.reason'), '$.request', '')
    ELSE json_set(json_remove(record, '$.result', '$.settlement.actor', '$.settlement.reason'), '$.request', '', '$.failure.message', '') END`;

/** Whether a row of `outbound_calls` is an emptied marked call kept only for its undo mark (#1621). */
export const IS_EMPTIED_MARKED_CALL = `(erased = 0 AND undo_state IS NOT NULL AND expires_at IS NULL AND (
  NOT json_valid(record) OR record = '{}' OR (
    json_extract(record, '$.request') = ''
    AND json_type(record, '$.result') IS NULL
    AND (json_type(record, '$.failure') IS NULL OR json_extract(record, '$.failure.message') = '')
    AND json_type(record, '$.settlement.actor') IS NULL
    AND json_type(record, '$.settlement.reason') IS NULL
  )))`;

/** What stays of an expired row that is marked for its undo: the key and the mark, never its texts. */
const EMPTIED: Readonly<Record<SqliteEffectTable, string>> = {
  fenced_effect_business_results: "result = ''",
  outbound_calls: `record = ${CALL_WITHOUT_PAYLOAD}`,
};

/** Removes the table's rows whose expiry has come at `due`; one marked for its undo is emptied and kept for good. How many. */
export function expiredEffects(
  database: DatabaseSync,
  table: SqliteEffectTable,
  due: number,
): number {
  const isDue = "expires_at IS NOT NULL AND expires_at <= ?";
  const emptied = database
    .prepare(
      `UPDATE ${table} SET ${EMPTIED[table]}, expires_at = NULL WHERE ${isDue} AND undo_state IS NOT NULL AND erased = 0`,
    )
    .run(due).changes;
  const removed = database.prepare(`DELETE FROM ${table} WHERE ${isDue}`).run(due).changes;
  return Number(emptied) + Number(removed);
}
