import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { CLUSTER_LEASE_EXPIRY } from "../cluster-lease-types.js";
import type { DemandQuery } from "../wake-demand.js";

/**
 * The clauses of the wake demand's statements (#786). They name the rows by alias: `r` a root's record (`terns`), `f` its fence,
 * `l` a lease. A tree with no fence row is neither frozen nor marked; one with no lease row is held by nobody.
 */

export const FROZEN = "(COALESCE(f.is_externally_paused, 0) = 1 OR f.hold_reason IS NOT NULL)";
/** A cancel or a stop ends a tree whatever freezes it. */
export const ENDING = "(f.cancel_requested_at IS NOT NULL OR f.stop_mode IS NOT NULL)";
export const MOVABLE = `(f.erased_at IS NULL AND (NOT ${FROZEN} OR ${ENDING}))`;
/** A root whose record says `running` under an operator's pause: a worker writes that it rests. A held one is the hold policy's. */
export const ROOT_MOVABLE = `(f.erased_at IS NULL AND (f.hold_reason IS NULL OR ${ENDING}))`;
/** Released 3 is retired: nobody gets that lease again. */
export const FREE =
  "(l.root_execution_id IS NULL OR l.released IN (1, 2) OR (l.released = 0 AND l.expires_at <= ?))";
/** The row only mirrors a cluster's lease: the cluster says whether it is live. */
export const MIRRORED = `(l.released = 0 AND l.expires_at = ${String(CLUSTER_LEASE_EXPIRY.getTime())})`;
export const FENCE_OF_RECORD =
  "LEFT JOIN agboss_tree_fences f ON f.tenant_id = r.tenant_id AND f.root_execution_id = r.run_id";
export const RECORD_OF = (alias: string): string =>
  `r.tenant_id = ${alias}.tenant_id AND r.run_id = ${alias}.root_execution_id`;

export interface Clause {
  readonly sql: string;
  readonly values: readonly SQLInputValue[];
}

/** `AND …` for the trees `query` asks for, over the record `r`; `isRecordKept`: also a tree with no record. */
export function askedOf(
  query: DemandQuery,
  tree = "r.tenant_id, r.run_id",
  isRecordKept = false,
): Clause {
  const { buildId, workflows } = query;
  const clauses: string[] = [];
  const values: SQLInputValue[] = [];
  if (workflows !== undefined) {
    const listed = `r.bundle IN (${workflows.map(() => "?").join(", ")})`;
    clauses.push(isRecordKept ? `(r.run_id IS NULL OR ${listed})` : listed);
    values.push(...workflows);
  }
  if (buildId !== undefined) {
    clauses.push(`(${tree}) IN (SELECT b.tenant_id, b.root_execution_id FROM agboss_execution_builds b
      WHERE b.latest_build_id = ?)`);
    values.push(buildId);
  }
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(""), values };
}

const Counted = z.object({ n: z.number() });
export const countOf = (
  database: DatabaseSync,
  sql: string,
  values: readonly SQLInputValue[],
): number => Counted.parse(database.prepare(sql).get(...values)).n;
