import type { DatabaseSync } from "node:sqlite";
import {
  isLate,
  slotTakenBy,
  type EnqueueRootOutcome,
  type KeptRoot,
} from "../root-queue-results.js";
import type { QueuedRootExecution } from "../root-execution-queue.repository.js";
import { boundToSource } from "./sqlite-erasure-source.js";
import { ExecutionRecordStatus } from "../execution-record-status.js";
import { COLLECTED } from "../fence-mark.js";
import { notedOver } from "./sqlite-root-over.js";
import { INSERT_SQL, rootOf, valuesOf } from "./sqlite-root-queue-rows.js";

/**
 * Saving a root into `root_execution_queue` (#1614): the erasure, replay and business-key checks and the insert, run in one
 * transaction; and the removal of ended ones.
 */

/** Whether the root's tree was erased: its fence row says so; nothing of it is written then. */
export const isErased = (
  database: DatabaseSync,
  root: Pick<QueuedRootExecution, "tenantId" | "executionId">,
): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM agboss_tree_fences
       WHERE tenant_id = ? AND root_execution_id = ? AND erased_at IS NOT NULL`,
    )
    .get(root.tenantId, root.executionId) !== undefined;

/** Whether the root of this very id is over (#1689): its ended row or its lease was removed, or its tree is being or was collected. */
const isEnded = (database: DatabaseSync, root: QueuedRootExecution): boolean =>
  database
    .prepare(
      `SELECT 1 AS found FROM execution_ids WHERE execution_id = ? AND tenant_id = ?
       AND (ended_token IS NOT NULL OR fence_collected >= ${String(COLLECTED)})`,
    )
    .get(root.executionId, root.tenantId) !== undefined;

/** The root queued under this very id, if any: an enqueue again of it replays it. */
const sameRoot = (database: DatabaseSync, root: QueuedRootExecution): unknown =>
  database
    .prepare("SELECT * FROM root_execution_queue WHERE tenant_id = ? AND execution_id = ?")
    .get(root.tenantId, root.executionId);

/** The rows of the root's business key: under the current secret's digest and, during a rotation, the previous one's. */
const keyed = (database: DatabaseSync, root: QueuedRootExecution): readonly unknown[] =>
  database
    .prepare(
      "SELECT * FROM root_execution_queue WHERE tenant_id = ? AND idempotency_key_digest IN (?, ?)",
    )
    .all(root.tenantId, root.idempotencyKeyDigest ?? null, root.previousKeyDigest ?? null);

type RootKey = Pick<QueuedRootExecution, "tenantId" | "executionId">;

/** The business key of a row cleared, when `also` holds for it: it replays nothing, and the key is free again. */
const clearKey = (database: DatabaseSync, stored: RootKey, also = ""): void => {
  database
    .prepare(
      `UPDATE root_execution_queue SET idempotency_key_digest = NULL, fingerprint = NULL,
         idempotency_expires_at = NULL WHERE tenant_id = ? AND execution_id = ?${also}`,
    )
    .run(stored.tenantId, stored.executionId);
};

/** The business key of a refused root given back (#1609), unless its row is erased: that key refuses a replay until it runs out. */
export const releasedKey = (database: DatabaseSync, stored: RootKey): void => {
  clearKey(database, stored, " AND erased = 0");
};

/** What a live business key of a stored row says of the new root, `undefined` when none is live. */
function keyedOutcome(
  database: DatabaseSync,
  root: QueuedRootExecution,
  now: number,
): EnqueueRootOutcome | undefined {
  for (const row of keyed(database, root)) {
    const stored = rootOf(row);
    const until = stored.idempotencyExpiresAt;
    if (until instanceof Date && until.getTime() <= now) {
      // an erased row's too: the key is unique, and a new root takes it
      clearKey(database, stored);
      continue;
    }
    // an erased root's row — tombstoned, or its tree's fence already erased — is refused, never replayed
    if (stored.erased === true || isErased(database, stored)) return { kind: "erased" };
    const isSame =
      stored.fingerprint !== undefined &&
      (stored.fingerprint === root.fingerprint || stored.fingerprint === root.previousFingerprint);
    return isSame ? { kind: "replayed", row: stored } : { kind: "conflict" };
  }
  return undefined;
}

/** What the row that holds the root's schedule slot (#1615) says, `undefined` when none does. */
function slotOutcome(
  database: DatabaseSync,
  root: QueuedRootExecution,
): EnqueueRootOutcome | undefined {
  if (root.scheduleSlotKey === undefined) return undefined;
  const row = database
    .prepare("SELECT * FROM root_execution_queue WHERE schedule_slot_key = ?")
    .get(root.scheduleSlotKey);
  if (row === undefined) return undefined;
  const stored = rootOf(row);
  return slotTakenBy(stored, stored.erased === true || isErased(database, stored), root);
}

/** Saves `root` as `Queued` unless its tree was erased, it is over (#1689) or it is a replay; run inside a transaction. */
export function savedRoot(
  database: DatabaseSync,
  root: QueuedRootExecution,
  now: number,
): EnqueueRootOutcome {
  if (isErased(database, root)) return { kind: "erased" };
  const same = sameRoot(database, root);
  if (same !== undefined) {
    const stored = rootOf(same);
    return stored.erased === true ? { kind: "erased" } : { kind: "replayed", row: stored };
  }
  // after its own row: one that is still there is replayed, and keeps its tree from being collected
  if (isEnded(database, root)) return { kind: "ended" };
  const outcome = keyedOutcome(database, root, now);
  if (outcome !== undefined) return outcome;
  const taken = slotOutcome(database, root);
  if (taken !== undefined) return taken;
  if (isLate(root, new Date(now))) return { kind: "late" };
  const bound = boundToSource(database, root);
  if (bound === undefined) return { kind: "erased" };
  database.prepare(INSERT_SQL).run(...valuesOf(bound));
  return {
    kind: "enqueued",
    row: rootOf(sameRoot(database, root)),
  };
}

/** The rows whose retention is over: `at` twice, then the roots that are kept. */
const OVERDUE = `ended_at IS NOT NULL AND ended_at < ?
  AND (idempotency_key_digest IS NULL
       OR (idempotency_expires_at IS NOT NULL AND idempotency_expires_at <= ?))
  AND (tenant_id, execution_id) NOT IN
      (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;

/** A paused root's row whose id does not say yet that the root is over: its run goes on once it is answered. */
const RESTING = `(status = '${ExecutionRecordStatus.Paused}' AND erased = 0 AND EXISTS (SELECT 1 FROM execution_ids i
  WHERE i.execution_id = root_execution_queue.execution_id AND i.tenant_id = root_execution_queue.tenant_id
    AND i.ended_token IS NULL AND COALESCE(i.fence_collected, -1) < ${String(COLLECTED)}))`;

/**
 * The rows that ended before `at` and hold no business key still valid then, but for `kept`, removed; how many. Run inside a
 * transaction: the ids learn in it that their roots are over (#1689), so a late save never finds neither the row nor the end.
 * A paused root's row stays without its payload and its key: nothing reads them once the root was claimed.
 */
export function sweptRoots(
  database: DatabaseSync,
  { at, now }: { readonly at: number; readonly now: number },
  kept: readonly KeptRoot[],
): number {
  const overdue = [
    ...[at, at],
    JSON.stringify(kept.map((root) => [root.tenantId, root.executionId])),
  ] as const;
  notedOver(database, { sql: `${OVERDUE} AND NOT ${RESTING}`, values: overdue }, now);
  const { changes } = database
    .prepare(`DELETE FROM root_execution_queue WHERE ${OVERDUE} AND NOT ${RESTING}`)
    .run(...overdue);
  database
    .prepare(
      `UPDATE root_execution_queue SET payload = NULL, payload_codec = NULL, idempotency_key_digest = NULL,
         fingerprint = NULL, idempotency_expires_at = NULL
       WHERE ${OVERDUE} AND ${RESTING} AND payload IS NOT NULL`,
    )
    .run(...overdue);
  return Number(changes);
}
