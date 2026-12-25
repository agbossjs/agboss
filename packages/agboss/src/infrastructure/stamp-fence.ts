import { fencedRefusalOf, scopeKeyOf } from "../app/lease-lost.js";
import type { ExecutionTree } from "./execution-tree.repository.js";
import { treeKeyOf, type InMemoryDatabase } from "./in-memory-database.js";

/**
 * The lease check of a build's stamp (#1614): a record store reads the tree's lease row in the stamp's own transaction
 * and lets through only the token the row has, held and not expired. No row, or another token on either side, refuses: a
 * lost lease may be a deleted row, and a row older than the token is a copy that lags or was restored, which proves
 * nothing. A cluster's lease is no exception: it is mirrored into this row before the cluster acknowledges it. An
 * application whose leases are on another database than its records gives no token (`leasesBesideRecords`).
 */

/** A tree's lease row as the check reads it. */
export interface LeaseRowSeen {
  readonly token: number;
  readonly isReleased: boolean;
  /** Ms. */
  readonly expiresAt: number;
}

/** Throws `ExecutionError.Fenced` unless the row says the lease is held at `token` at `now` (ms). */
export function refusedUnlessHeld(
  tree: ExecutionTree,
  token: number,
  row: LeaseRowSeen | undefined,
  now: number,
): void {
  if (row?.token === token && !row.isReleased && row.expiresAt > now) return;
  throw fencedRefusalOf({
    scopeKey: scopeKeyOf(tree.tenantId, tree.rootExecutionId),
    token,
    observedToken: row?.token,
  });
}

/** The check over the in-memory leases, in the stamp's own synchronous step. */
export const inMemoryStampFence =
  (database: InMemoryDatabase, now: () => Date) =>
  (tree: ExecutionTree, token: number): void => {
    const row = database.executionLeases.get(treeKeyOf(tree.tenantId, tree.rootExecutionId));
    const seen =
      row === undefined
        ? undefined
        : {
            token: row.lease.token,
            isReleased: row.released,
            expiresAt: row.lease.expiresAt.getTime(),
          };
    refusedUnlessHeld(tree, token, seen, now().getTime());
  };
