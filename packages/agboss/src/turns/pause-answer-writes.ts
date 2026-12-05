import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { readStoredRow } from "../core/stored-json.js";
import { ActorShape, actorIdsOf } from "../core/actors/actor-shapes.js";
import { ANSWERS_ACTORS, actorsOf } from "../core/actors/sqlite-actors.js";
import type { PauseAnswerEntry, TurnStore } from "./types.js";

/** The row a pause answer is kept as: its `asked_at` is the `toISOString()` text of the instant (a column sorts by it). */
const answerParams = (entry: PauseAnswerEntry): SQLInputValue[] => [
  entry.tenantId,
  entry.rootExecutionId,
  entry.stepKey,
  entry.askedAt.toISOString(),
  entry.record,
];

const PauseAnswerRow = z.object({ record: z.string() });

/**
 * An entry as the rewrites of its tenant say it is kept (#1471): an anonymised actor's id in its record is its pseudonym;
 * the entry itself when the tenant has no rewrite. The ids the record names are what its index rows say.
 */
function guardedEntry(
  db: DatabaseSync,
  entry: PauseAnswerEntry,
): { readonly entry: PauseAnswerEntry; readonly ids: readonly string[] } {
  const { guard } = actorsOf(db);
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.record);
  } catch {
    // a record that is no JSON names no actor a store could find: it is kept as it came
    return { entry, ids: [] };
  }
  const kept = guard.value(entry.tenantId, ActorShape.AnswerRecord, parsed);
  return {
    entry: kept === parsed ? entry : { ...entry, record: JSON.stringify(kept) },
    ids: actorIdsOf(ActorShape.AnswerRecord, kept),
  };
}

const indexedAnswer = (db: DatabaseSync, entry: PauseAnswerEntry, ids: readonly string[]): void => {
  actorsOf(db).index(ANSWERS_ACTORS, entry.tenantId, [entry.rootExecutionId, entry.stepKey], ids);
};

/** The pause answer log (#267 S107): an entry kept once per pause, read per tree in the order asked. */
export function pauseAnswerWrites(
  db: DatabaseSync,
): Pick<TurnStore, "appendPauseAnswer" | "markNotTaken" | "pauseAnswersOf"> {
  return {
    appendPauseAnswer: (written) => {
      const { entry, ids } = guardedEntry(db, written);
      const { changes } = db
        .prepare(
          `INSERT OR IGNORE INTO pause_answers (tenant_id, root_execution_id, step_key, asked_at, record)
         VALUES (?, ?, ?, ?, ?)`,
        )
        .run(...answerParams(entry));
      if (Number(changes) > 0) indexedAnswer(db, entry, ids);
      return Promise.resolve();
    },
    // the entry's place (`asked_at`, row) stays: only its record is replaced
    markNotTaken: (written) => {
      const { entry, ids } = guardedEntry(db, written);
      db.prepare(
        `INSERT INTO pause_answers (tenant_id, root_execution_id, step_key, asked_at, record)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, root_execution_id, step_key) DO UPDATE SET record = excluded.record`,
      ).run(...answerParams(entry));
      indexedAnswer(db, entry, ids);
      return Promise.resolve();
    },
    pauseAnswersOf: (tenantId, rootExecutionId) => {
      const rows = db
        .prepare(
          `SELECT record FROM pause_answers WHERE tenant_id = ? AND root_execution_id = ?
           ORDER BY asked_at, rowid`,
        )
        .all(tenantId, rootExecutionId);
      return Promise.resolve(
        rows.map(
          (row) => readStoredRow({ what: "pause answer", row, schema: PauseAnswerRow }).record,
        ),
      );
    },
  };
}

/** What a kept pause answer is keyed by: its step's key and when it was asked (the whole of it as JSON). */
interface KeptPauseAnswer {
  readonly step: { readonly idempotencyKey: string };
  readonly askedAt: Date;
}

/** A pause answer as a Turn store keeps it: by its tree and its step key, the record as JSON. */
export const pauseAnswerEntryOf = (
  tenantId: string,
  rootExecutionId: string,
  answer: KeptPauseAnswer,
): PauseAnswerEntry => ({
  tenantId,
  rootExecutionId,
  stepKey: answer.step.idempotencyKey,
  askedAt: answer.askedAt,
  record: JSON.stringify(answer),
});
