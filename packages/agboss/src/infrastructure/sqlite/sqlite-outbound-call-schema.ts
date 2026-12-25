import { EffectErasedError } from "../../core/erasure-errors.js";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { previousIdentityOf } from "../fenced-effect-key.js";
import type { EffectKey } from "../fenced-effect.repository.js";
import type { OutboundCallRecord } from "../outbound-call-record.js";
import { OutboundCallStatus } from "../outbound-call-status.js";
import { StoreError } from "../../core/error-families/store-errors.js";
import { callOfStep } from "../step-rows.js";
import { parsedStoredJson } from "../stored-step.js";
import { readStoredRow } from "../../core/stored-json.js";
import { undoFactsIn } from "./sqlite-undo-columns.js";

/**
 * The `outbound_calls` table (#505, #825). `seq` is the row's place in the record order — an
 * `INTEGER PRIMARY KEY AUTOINCREMENT`, so the rowid is declared: `VACUUM` or a dump and restore
 * keep it, and no number is given twice, even after the highest row is pruned. The paged listing
 * reads by it. `expires_at` (#1317) is when an ended call may be removed (`NULL` while it is
 * pending, and for `Ttl.Forever`: never). `undo_state`, `undo_begun_by` and `relied_by` (#1621) are written by `markUndoBegun` and `relyOn`
 * only: no other write of the record touches them.
 */
const OUTBOUND_CALLS_TABLE = `
CREATE TABLE IF NOT EXISTS outbound_calls (
  scope_key TEXT NOT NULL, idempotency_key TEXT NOT NULL, name TEXT NOT NULL,
  tenant_id TEXT NOT NULL, root_execution_id TEXT NOT NULL, status TEXT NOT NULL,
  expires_at INTEGER, record TEXT NOT NULL, business_key TEXT,
  owner_id TEXT, thread_id TEXT, erased INTEGER NOT NULL DEFAULT 0,
  undo_state TEXT, undo_begun_by TEXT, relied_by TEXT,
  seq INTEGER PRIMARY KEY AUTOINCREMENT);`;

/** A field of the record; `NULL` in one that is no JSON: such a row never stops an index, a write or the file's opening. */
const fieldOf = (name: string): string =>
  `CASE WHEN json_valid(record) THEN json_extract(record, '$.${name}') END`;

/** The key the call was sent with: its index and what reads by it share one text. */
export const SENT_KEY = `(${fieldOf("idempotencyKey")})`;
/** When the current attempt started; one written without that time: when it was recorded. */
export const PENDING_FROM = `COALESCE(${fieldOf("attemptStartedAt")}, ${fieldOf("recordedAt")})`;

const INDEXES = `
CREATE UNIQUE INDEX IF NOT EXISTS outbound_calls_by_step
  ON outbound_calls (scope_key, idempotency_key, name) WHERE business_key IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS outbound_calls_by_business_key
  ON outbound_calls (tenant_id, name, business_key) WHERE business_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS outbound_calls_by_owner_step
  ON outbound_calls (tenant_id, idempotency_key, name) WHERE business_key IS NULL;
CREATE INDEX IF NOT EXISTS outbound_calls_by_tree ON outbound_calls (tenant_id, root_execution_id);
CREATE INDEX IF NOT EXISTS outbound_calls_by_status ON outbound_calls (tenant_id, status, seq);
CREATE INDEX IF NOT EXISTS outbound_calls_expiry ON outbound_calls (expires_at);
CREATE INDEX IF NOT EXISTS outbound_calls_by_sent_key ON outbound_calls (tenant_id, ${SENT_KEY});
CREATE INDEX IF NOT EXISTS outbound_calls_pending_from
  ON outbound_calls (${PENDING_FROM}) WHERE status = 'pending' AND erased = 0;`;

export const OUTBOUND_CALLS_SCHEMA = `${OUTBOUND_CALLS_TABLE}${INDEXES}`;

/** The columns an intent is written with: `seq` is the table's to give. */
export const OUTBOUND_CALL_COLUMNS =
  "scope_key, idempotency_key, name, tenant_id, root_execution_id, status, expires_at, record, business_key, owner_id, thread_id";

// whatever lease wrote it (#1868): the key begins with the execution that owns the step
const BY_STEP = "tenant_id = ? AND idempotency_key = ? AND name = ? AND business_key IS NULL";
const BY_BUSINESS_KEY = "tenant_id = ? AND name = ? AND business_key = ?";

/** Where a found record keeps its row's `seq`: a symbol, so it is never written with the record. */
export const ROW = Symbol("agboss.outbound-call.row");

/** Where `key`'s rows are (#508): by its step, or by its tenant, name and business key. */
const whereOf = (key: EffectKey): readonly [string, readonly string[]] =>
  key.businessKey === undefined
    ? [BY_STEP, [key.tenantId, key.idempotencyKey, key.name]]
    : [BY_BUSINESS_KEY, [key.tenantId, key.name, key.businessKey]];

/** The row as its writer read it: its status, attempt and attempt owner (#508). */
export const AS_READ =
  "status = ? AND json_extract(record, '$.attempt') = ? AND json_extract(record, '$.attemptOwner') = ?";

const RecordRow = z.object({ record: z.string() });
/** What a row's record has at least: an object that names its call and where it is (#1230). */
const StoredRecord = z.looseObject({ name: z.string(), status: z.string() });

/** A row's record, as the store wrote it, with what its row keeps of its undo (#1621). */
export const recordOf = (row: unknown): OutboundCallRecord => {
  // the column holds exactly what `save` wrote, an object (checked)
  const record: unknown = parsedStoredJson({
    what: "outbound call record",
    text: readStoredRow({ what: "outbound call record", row, schema: RecordRow }).record,
    schema: StoredRecord,
  });
  return { ...(record as OutboundCallRecord), ...undoFactsIn(row) };
};

/** The columns `recordOf` reads. */
export const READ_COLUMNS = "seq, record, undo_state, undo_begun_by, relied_by";

/** The text of the `record` column: what the undo writes has columns of its own (#1621), which no write of the record touches. */
export function recordTextOf(record: OutboundCallRecord): string {
  const text = { ...record };
  Reflect.deleteProperty(text, "undoState");
  Reflect.deleteProperty(text, "undoBegunBy");
  Reflect.deleteProperty(text, "reliedBy");
  return JSON.stringify(text);
}

const ListedRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  name: z.string(),
  status: z.enum(OutboundCallStatus),
});

/** The columns `listedRecordOf` reads. */
export const LISTED_COLUMNS =
  "tenant_id, root_execution_id, name, status, record, undo_state, undo_begun_by, relied_by";

/** Not a damaged row whose data was erased: nothing of it is left to list. */
export const LISTED = "NOT (erased = 1 AND record = '{}')";

/** What a field of a damaged record shows. */
const DAMAGED = "<unreadable>";

/**
 * A row of a listing: one whose record is damaged is named by its columns and marked `unreadable`, so that it hides no other
 * (#1843). A read by key throws on it (`recordOf`): what became of the call cannot be told.
 */
export function listedRecordOf(row: unknown): OutboundCallRecord {
  try {
    return recordOf(row);
  } catch (error) {
    if (!(error instanceof StoreError.UnreadableRecord)) throw error;
    const at = readStoredRow({ what: "outbound call", row, schema: ListedRow });
    return {
      tenantId: at.tenant_id,
      rootExecutionId: at.root_execution_id,
      executionId: at.root_execution_id,
      name: at.name,
      status: at.status,
      unreadable: true,
      ...{ workflow: DAMAGED, target: DAMAGED, operation: DAMAGED, idempotencyKey: DAMAGED },
      ...{ request: DAMAGED, attempt: 0, attemptOwner: DAMAGED, token: 0, leaseExecutionId: "" },
      ...{ step: { nodeId: DAMAGED, visitNumber: 0 }, recordedAt: new Date(0).toISOString() },
    };
  }
}

/** A row as its writer found it: its place in the table, which no other row is ever given. */
export type FoundCall = OutboundCallRecord & { readonly [ROW]: number };

/**
 * The intent of `key`: under its own business key — or, after a rotation of the idempotency secret
 * (#1317d), under the digest the previous secret made of it.
 */
export function recordFound(
  database: DatabaseSync,
  key: EffectKey,
  attemptOwner?: string,
): FoundCall | undefined {
  for (const at of [key, previousIdentityOf(key)]) {
    if (at === undefined) continue;
    const [where, values] = whereOf(at);
    const rows = database
      .prepare(`SELECT ${READ_COLUMNS}, erased FROM outbound_calls WHERE ${where} ORDER BY seq`)
      .all(...values);
    // an erased key (#1471) keeps its mark and no payload: a replay of it is refused, before any comparison
    if (rows.some(({ erased }) => erased === 1)) throw new EffectErasedError();
    const calls = rows.map((row) => ({ ...recordOf(row), [ROW]: Number(row.seq) }));
    if (calls.length > 0) return callOfStep(key, calls, attemptOwner);
  }
  return undefined;
}
