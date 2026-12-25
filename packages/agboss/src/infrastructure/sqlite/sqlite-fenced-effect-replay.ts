import { EffectErasedError } from "../../core/erasure-errors.js";
import { z } from "zod";
import { readStoredRow, parsedStoredJson } from "../../core/stored-json.js";
import { storedOriginOf, StoredKeyFactsSchema, type StoredKeyFacts } from "../fenced-effect-key.js";
import type { DatabaseSync } from "node:sqlite";
import { EffectUndoState, type EffectUndoFacts } from "../effect-undo.js";
import type { FoundUndoState } from "../effect-undo-read.js";
import { undoFactsIn } from "./sqlite-undo-columns.js";
import { replayWriterOf } from "../fenced-effect-writer.js";
import {
  IdempotencyRunStatus,
  type EffectKey,
  type IdempotencyRunOutcome,
} from "../fenced-effect.repository.js";

const ResultRow = z.object({
  row_id: z.number().default(0),
  token: z.number(),
  result: z.string().nullable(),
  facts: z.string().nullable().default("{}"),
  erased: z.number().default(0),
});

/** A stored row of `key`: in the step's table, or by its business key (#508). */
export function storedRowOf(database: DatabaseSync, key: EffectKey): unknown {
  if (key.businessKey === undefined)
    return database
      .prepare(
        // whatever lease wrote it (#1868); up to 0.1.3 each lease wrote its own: an erased one refuses, else the first counts
        "SELECT token, result, erased FROM fenced_effect_results WHERE tenant_id = ? AND idempotency_key = ? AND name = ? ORDER BY erased DESC, stored_at, rowid LIMIT 1",
      )
      .get(key.tenantId, key.idempotencyKey, key.name);
  const read = database.prepare(
    "SELECT rowid AS row_id, token, result, facts, erased, undo_state, undo_begun_by, relied_by FROM fenced_effect_business_results WHERE tenant_id = ? AND name = ? AND business_key = ?",
  );
  // after a rotation of the idempotency secret: the row of the previous digest (#1317d)
  const row: unknown = read.get(key.tenantId, key.name, key.businessKey);
  const { previousBusinessKey } = key;
  return row === undefined && previousBusinessKey !== undefined
    ? read.get(key.tenantId, key.name, previousBusinessKey)
    : row;
}

/** A stored row, read and checked. */
interface StoredEffect extends EffectUndoFacts {
  /** Its rowid; 0 for a step's own row, which has no undo mark. */
  readonly rowId: number;
  readonly token: number;
  /** Its JSON; `""` once a row marked for its undo expired (#1621). */
  readonly result: string;
  readonly facts: StoredKeyFacts;
  /** The execution that wrote it, when it says. */
  readonly makerId: string | undefined;
}

/**
 * A stored row of `key`. One of the wrong type, facts that are no JSON or no object are `StoreError.UnreadableRecord` (#1230); an
 * erased key (#1471) keeps its mark and no payload: refused before any comparison with its facts.
 */
export function storedEffectIn(key: EffectKey, row: unknown): StoredEffect {
  const ids = { name: key.name };
  const what = "fenced effect";
  const stored = readStoredRow({ what, row, schema: ResultRow, ids: () => ids });
  const { result, facts: text } = stored;
  if (stored.erased === 1 || result === null || text === null) throw new EffectErasedError();
  // written by this store from the key's facts; an object, and its step is checked by storedOriginOf
  const facts = parsedStoredJson({
    what: "fenced effect facts",
    text,
    ids,
    schema: StoredKeyFactsSchema,
  });
  const makerId = storedOriginOf(facts.origin)?.executionId;
  return {
    rowId: stored.row_id,
    token: stored.token,
    result,
    facts,
    makerId,
    ...undoFactsIn(row),
  };
}

/**
 * The outcome of a stored row of `key` (#500, #508): its result and token, and the step that wrote it
 * when another did. A result that is no JSON is `StoreError.UnreadableRecord` (#1230); an effect that is undone is refused (#1621).
 */
export function replayOfRow<TResult>(key: EffectKey, row: unknown): IdempotencyRunOutcome<TResult> {
  const { token, result, facts, undoState } = storedEffectIn(key, row);
  const writer = replayWriterOf(key, { ...facts, result, undoState });
  const ids = { name: key.name };
  return {
    status: IdempotencyRunStatus.Replayed,
    result: parsedStoredJson({ what: "fenced effect result", text: result, ids }) as TResult,
    token,
    ...writer,
  };
}

/** Read-only undo mark and reliers of `key` on SQLite (`effect-undo-read.ts`). */
export function sqliteUndoStateOf(
  database: DatabaseSync,
  key: EffectKey,
): Promise<FoundUndoState | undefined> {
  const row = storedRowOf(database, key);
  if (row === undefined) return Promise.resolve(undefined);
  const parsed = storedEffectIn(key, row);
  return Promise.resolve({
    undoState: parsed.result === "" ? EffectUndoState.Begun : parsed.undoState,
    makerId: parsed.makerId,
    reliedBy: parsed.reliedBy,
  });
}
