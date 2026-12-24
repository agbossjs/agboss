import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  heldCursorOf,
  heldCursorParsed,
  HoldReason,
  holdReasonOfWord,
  KNOWN_HOLD_WORDS,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
} from "../execution-hold.js";

/**
 * The listing of the held trees on a SQLite file (#1458): a read of the hold's columns of `agboss_tree_fences`
 * (`sqlite-framework-hold.ts` writes them), a hold of a reason this build does not know included (#1851).
 */

const HeldRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  hold_reason: z.string(),
  hold_build: z.string().nullable(),
  held_at: z.number(),
  lift_at: z.number().nullable(),
  hold_epoch: z.number(),
  hold_action_at: z.number().nullable(),
});

/** A held row as the tree a caller sees. */
const heldTreeOf = (row: z.infer<typeof HeldRow>): HeldTree => ({
  tenantId: row.tenant_id,
  rootExecutionId: row.root_execution_id,
  hold: {
    ...holdReasonOfWord(row.hold_reason),
    ...(row.hold_build === null ? {} : { heldByBuildId: row.hold_build }),
    heldAt: row.held_at,
    liftAt: row.lift_at,
    holdEpoch: row.hold_epoch,
  },
  nextActionAt: row.hold_action_at,
});

/** The `WHERE` of a listing and its values: the filters the query gives, and the keyset after the cursor. */
function whereOf(query: HeldTreeQuery): { readonly clauses: string[]; readonly values: string[] } {
  const after = heldCursorParsed(query.after);
  const isUnrecognised = query.reason === HoldReason.Unrecognised;
  const filters: [string, string | undefined][] = [
    ["tenant_id = ?", query.tenantId],
    ["hold_reason = ?", isUnrecognised ? undefined : query.reason],
    ["hold_build = ?", query.heldByBuildId],
  ];
  const given = filters.filter((filter): filter is [string, string] => filter[1] !== undefined);
  return {
    clauses: [
      "hold_reason IS NOT NULL",
      ...(isUnrecognised
        ? [`hold_reason NOT IN (${KNOWN_HOLD_WORDS.map(() => "?").join(", ")})`]
        : []),
      ...given.map(([clause]) => clause),
      ...(after === undefined
        ? []
        : ["(tenant_id > ? OR (tenant_id = ? AND root_execution_id > ?))"]),
    ],
    values: [
      ...(isUnrecognised ? KNOWN_HOLD_WORDS : []),
      ...given.map(([, value]) => value),
      ...(after === undefined ? [] : [after.tenantId, after.tenantId, after.rootExecutionId]),
    ],
  };
}

/** One page of the held trees, keyset-ordered by `(tenant_id, root_execution_id)`. */
export function heldTreesOf(database: DatabaseSync, query: HeldTreeQuery): HeldTreePage {
  const { clauses, values } = whereOf(query);
  const rows = database
    .prepare(
      `SELECT tenant_id, root_execution_id, hold_reason, hold_build, held_at, lift_at, hold_epoch,
         hold_action_at
       FROM agboss_tree_fences WHERE ${clauses.join(" AND ")}
       ORDER BY tenant_id, root_execution_id LIMIT ?`,
    )
    .all(...values, query.limit + 1)
    .map((row) => HeldRow.parse(row));
  const items = rows.slice(0, query.limit).map(heldTreeOf);
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
  };
}
