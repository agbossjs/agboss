import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import type { PauseFilter, PausePage, PauseScanAfter } from "../pause-notices.js";
import { PauseStatus, type PauseRecord } from "../pause-record.js";
import { pageOf, type SequencedPause } from "../pause-scans.js";
import { toPauseRecord } from "./sqlite-pause-row-statements.js";

/**
 * The scans of `SqlitePausedExecutionRepository` (#935, #910 rules 9, 10, 14): the deadline and
 * reminder scans on their indexes, the pages by `seq` — the declared, never reused insertion sequence, the cursor's
 * text — and the retention's look and delete.
 */

const SequenceRow = z.object({ seq: z.number() });

/** What the retention removes: closed, resolved before the cutoff, with no live mailbox (I11). */
const REMOVABLE = `(p.status IN ('taken', 'cancelled') AND p.resolved_at IS NOT NULL AND p.resolved_at < ?
  AND NOT EXISTS (SELECT 1 FROM pauses r WHERE r.tenant_id = p.tenant_id
    AND r.pause_id = CASE WHEN json_valid(p.pause) THEN json_extract(p.pause, '$.reassignedTo') END)
  AND NOT EXISTS (SELECT 1 FROM pause_notices n WHERE n.tenant_id = p.tenant_id
    AND n.pause_id = p.pause_id AND n.is_dead = 0 AND n.head_written_at IS NOT NULL))`;

/** A row with its insertion sequence, as the page reads it. */
const sequenced = (row: unknown): SequencedPause => ({
  pause: toPauseRecord(row),
  seq: SequenceRow.parse(row).seq,
});

/** The conditions of a filter over alias `p`; the assignee and the reference are read from the pause's JSON. */
function filterClauses(filter: PauseFilter): {
  readonly clauses: readonly string[];
  readonly values: readonly SQLInputValue[];
} {
  const clauses = [`p.status IN (${filter.statuses.map(() => "?").join(", ")})`];
  const values: SQLInputValue[] = [...filter.statuses];
  const add = (clause: string, value: SQLInputValue): void => {
    clauses.push(clause);
    values.push(value);
  };
  if (filter.target !== undefined) add("p.target = ?", filter.target);
  if (filter.expiresBefore !== undefined)
    add("p.expires_at IS NOT NULL AND p.expires_at < ?", filter.expiresBefore.toISOString());
  if (filter.channel !== undefined)
    add(
      `CASE WHEN json_valid(p.pause) THEN json_extract(p.pause, '$.channel') END = ?`,
      filter.channel,
    );
  if (filter.assignee !== undefined)
    add("p.seq IN (SELECT seq FROM pause_assignees WHERE assignee = ?)", filter.assignee);
  if (filter.pauseId !== undefined) add("p.pause_id = ?", filter.pauseId);
  if (filter.externalRef !== undefined)
    add(
      `CASE WHEN json_valid(p.pause) THEN json_extract(p.pause, '$.externalRef') END = ?`,
      filter.externalRef,
    );
  return { clauses, values };
}

export class SqlitePauseScans {
  constructor(private readonly database: DatabaseSync) {}

  /** `Pending` pauses with `column ≤ at`, by `(column, tenant, id)`, on the column's index. */
  pendingDue(
    column: "expires_at" | "remind_at",
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): readonly PauseRecord[] {
    // `after`: the keyset past the page before, in the order's own terms (#1070)
    const past = after === undefined ? "" : `AND (${column}, tenant_id, pause_id) > (?, ?, ?)`;
    const keyset =
      after === undefined ? [] : [after.at.toISOString(), after.tenantId, after.pauseId];
    return this.database
      .prepare(
        `SELECT * FROM pauses WHERE status = ? AND ${column} IS NOT NULL AND ${column} <= ? ${past}
           ORDER BY ${column}, tenant_id, pause_id LIMIT ?`,
      )
      .all(PauseStatus.Pending, at.toISOString(), ...keyset, limit)
      .map(toPauseRecord);
  }

  /** The pending pauses whose poll is due at `at` (#1492), by `(next_poll_at, tenant, id)`, on the polls' partial index. */
  duePolls(at: Date, limit: number, after?: PauseScanAfter): readonly PauseRecord[] {
    const past = after === undefined ? "" : "AND (next_poll_at, tenant_id, pause_id) > (?, ?, ?)";
    const keyset =
      after === undefined ? [] : [after.at.toISOString(), after.tenantId, after.pauseId];
    const now = at.toISOString();
    return this.database
      .prepare(
        `SELECT * FROM pauses WHERE status = 'pending' AND next_poll_at IS NOT NULL AND next_poll_at <= ?
           AND (poll_claimed_until IS NULL OR poll_claimed_until <= ?)
           AND (expires_at IS NULL OR expires_at > ?) ${past}
           ORDER BY next_poll_at, tenant_id, pause_id LIMIT ?`,
      )
      .all(now, now, now, ...keyset, limit)
      .map(toPauseRecord);
  }

  /** The replacements of a reassignment still `Pending` and unsent, made before `cutoff` (#946), by `seq`. */
  reassignedUnsent(cutoff: Date, limit: number, after?: PauseScanAfter): readonly PauseRecord[] {
    const asked = "CASE WHEN json_valid(pause) THEN json_extract(pause, '$.askedAt') END";
    const past = after === undefined ? "" : `AND (${asked}, tenant_id, pause_id) > (?, ?, ?)`;
    const keyset =
      after === undefined ? [] : [after.at.toISOString(), after.tenantId, after.pauseId];
    return this.database
      .prepare(
        `SELECT * FROM pauses WHERE status = 'pending' AND is_sent = 0
           AND CASE WHEN json_valid(pause) THEN json_extract(pause, '$.reassignedFrom') END IS NOT NULL
           AND ${asked} < ? ${past}
           ORDER BY ${asked}, tenant_id, pause_id LIMIT ?`,
      )
      .all(cutoff.toISOString(), ...keyset, limit)
      .map(toPauseRecord);
  }

  /** A page of the pauses `where` selects (a clause over alias `p`), after the cursor's sequence. */
  page(
    where: { readonly clause: string; readonly values: readonly SQLInputValue[] },
    from: number,
    limit: number,
  ): PausePage {
    const rows = this.database
      .prepare(
        `SELECT p.*, p.seq FROM pauses p WHERE p.seq > ? AND ${where.clause}
           ORDER BY p.seq LIMIT ?`,
      )
      .all(from, ...where.values, limit + 1)
      .map(sequenced);
    return pageOf(rows, limit);
  }

  /** The open pauses (`Pending`, `Resolved`) after the cursor. */
  open(from: number, limit: number): PausePage {
    return this.page(
      { clause: "p.status IN (?, ?)", values: [PauseStatus.Pending, PauseStatus.Resolved] },
      from,
      limit,
    );
  }

  /** One tenant's pauses `filter` selects, after the cursor. */
  ofTenant(tenantId: string, filter: PauseFilter, from: number, limit: number): PausePage {
    const { clauses, values } = filterClauses(filter);
    return this.page(
      { clause: ["p.tenant_id = ?", ...clauses].join(" AND "), values: [tenantId, ...values] },
      from,
      limit,
    );
  }

  /** Every tenant's pauses `filter` selects, after the cursor. */
  ofAllTenants(filter: PauseFilter, from: number, limit: number): PausePage {
    const { clauses, values } = filterClauses(filter);
    return this.page({ clause: clauses.join(" AND "), values }, from, limit);
  }

  /** What `removeClosedBefore(cutoff)` removes: a page, after the cursor's sequence. */
  closedBefore(cutoff: Date, from: number, limit: number): PausePage {
    return this.page({ clause: REMOVABLE, values: [cutoff.toISOString()] }, from, limit);
  }

  /** Removes what `closedBefore` lists, and their mailboxes (call inside a transaction). */
  removeClosedBefore(cutoff: Date): void {
    const at = cutoff.toISOString();
    this.database
      .prepare(
        `DELETE FROM pause_notices WHERE EXISTS (SELECT 1 FROM pauses p
           WHERE p.tenant_id = pause_notices.tenant_id AND p.pause_id = pause_notices.pause_id
             AND ${REMOVABLE})`,
      )
      .run(at);
    this.database.prepare(`DELETE FROM pauses AS p WHERE ${REMOVABLE}`).run(at);
  }
}
