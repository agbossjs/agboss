import { erasedFencedOf } from "../app/cancel-fenced.js";
import type { ExecutionError } from "../core/error-families/run-errors.js";

/**
 * A write of a payload-writing store after its tree was erased (#1471, #1453 decision 25): the store looks at the tree's
 * terminal `erased_at` inside its own write, in the transaction that would keep the value, and refuses it — nothing is
 * written, no instance continues the tree. The refusal is the one the fenced effects and the outbound calls give.
 */

/** What names the tree a write belongs to: the argument of {@link erasedWriteOf}. */
export interface WrittenTree {
  /** The tenant of the tree's rows. */
  readonly tenantId: string;
  /** The root execution whose tree the write belongs to. */
  readonly rootExecutionId: string;
}

/**
 * The refusal of `writer`'s write: `ExecutionError.Erased`, naming the tree and the writer, never a value.
 *
 * For a store author (`@agboss/core/stores`, #1599): throw it from a payload write (a checkpoint's `putWrites`, a stored
 * value) that finds its tree's `erased_at` set inside the write's own transaction, so a late writer's value is never
 * kept and its caller gets the same error the core's fenced effects and outbound calls give. `writer` names what wrote
 * (a method, a table), never the value.
 */
export const erasedWriteOf = (tree: WrittenTree, writer: string): ExecutionError.Erased =>
  erasedFencedOf({
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });
