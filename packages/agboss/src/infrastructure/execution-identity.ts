import type { ForkOrigin } from "./fork-origin.js";

/**
 * An execution's identity (#591): its id, made once by the application's `IdGenerator`, and the
 * tenant it was made for. Unique by `executionId` alone, across tenants: the steps' idempotency
 * keys (`<executionId>:<nodeId>:<visit>`) and the key an outbound call sends with no business key
 * carry no tenant.
 */
export interface ExecutionIdentity {
  /** The id: a root's, a child's or a recursion level's. */
  readonly executionId: string;
  /** The tenant it was made for (kept, never part of the key). */
  readonly tenantId: string;
  /**
   * Where an erasure finds the tree (#1471): the owner and the thread it is started for, and — for a
   * child or a recursion level — the root it belongs to (absent: the id is a root's). The claim
   * refuses a start an erasure blocks (`ErasureInProgressError`) in its own transaction.
   */
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly rootExecutionId?: string | undefined;
  /**
   * The source of a live fork's root (#1621), kept on its fence row, which is then written whatever keys it has. Refused in the
   * claim's transaction: a source whose keys an erasure blocks (`ErasureInProgressError`), an erased one
   * (`ExecutionError.Erased`), and one that is no known root of the tenant or was collected (`ForkSourceGoneError`).
   */
  readonly forkedFrom?: ForkOrigin | undefined;
}
