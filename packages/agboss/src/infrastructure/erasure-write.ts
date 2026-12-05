import { erasedFencedOf } from "../app/cancel-fenced.js";
import type { ExecutionError } from "../core/error-families/run-errors.js";

/**
 * A write of a payload-writing store after its tree was erased (#1471, #1453 decision 25): the store looks at the tree's
 * terminal `erased_at` inside its own write, in the transaction that would keep the value, and refuses it — nothing is
 * written, no instance continues the tree. The refusal is the one the fenced effects and the outbound calls give.
 */

/** What names the tree a write belongs to. */
export interface WrittenTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The refusal of `writer`'s write: `ExecutionError.Erased`, naming the tree and the writer, never a value. */
export const erasedWriteOf = (tree: WrittenTree, writer: string): ExecutionError.Erased =>
  erasedFencedOf({
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });
