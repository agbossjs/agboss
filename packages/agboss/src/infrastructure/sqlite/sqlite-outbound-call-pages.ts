import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  outboundCallPageOf,
  pageLimitOf,
  placeOfCursor,
  type OutboundCallStatusQuery,
} from "../outbound-call-pages.js";
import type { Page } from "../../app/page.js";
import type { OutboundCallRecord } from "../outbound-call-record.js";
import { LISTED, LISTED_COLUMNS, listedRecordOf } from "./sqlite-outbound-call-schema.js";

const PagedRow = z.object({ seq: z.number().int(), record: z.string() });

const PAGE = `SELECT seq, ${LISTED_COLUMNS} FROM outbound_calls WHERE tenant_id = ? AND status = ? AND seq > ? AND ${LISTED} ORDER BY seq LIMIT ?`;

/**
 * A page of a tenant's calls in `status` on the SQLite file (#825): keyset on `seq` — the row's
 * declared rowid, kept while it lives (a `VACUUM` or a restore keeps it too) and never given again
 * (`AUTOINCREMENT`), so no page repeats or skips one. The cursor is the page's last `seq`, as text; a
 * refused limit or cursor rejects the call.
 */
export function sqlitePageOf(
  database: DatabaseSync,
  query: OutboundCallStatusQuery,
): Promise<Page<OutboundCallRecord>> {
  return new Promise((resolve) => {
    const { tenantId, status, cursor } = query;
    const limit = pageLimitOf(query.limit);
    const from = cursor === undefined ? 0 : placeOfCursor(cursor);
    const rows = database
      .prepare(PAGE)
      .all(tenantId, status, from, limit + 1)
      .map((row) => ({ place: PagedRow.parse(row).seq, record: listedRecordOf(row) }));
    resolve(outboundCallPageOf(rows, limit));
  });
}

const OF_TREE = `SELECT ${LISTED_COLUMNS} FROM outbound_calls WHERE tenant_id = ? AND root_execution_id = ? AND ${LISTED} ORDER BY seq`;

/** The calls of a tree, in the order recorded: a damaged one is listed by its columns and hides no other (#1843). */
export const sqliteCallsOfTree = (
  database: DatabaseSync,
  tenantId: string,
  rootExecutionId: string,
): readonly OutboundCallRecord[] =>
  database.prepare(OF_TREE).all(tenantId, rootExecutionId).map(listedRecordOf);
