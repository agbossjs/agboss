/**
 * The root lease of the instance that finishes a tree (#1850): its token, and the instance that holds it — an
 * `ExecutionLease` fits. What `completeUnlessInterrupted` and `completeUnderLease` compare with the tree's lease row.
 */
export interface FinishingLease {
  readonly token: number;
  readonly holderInstanceId?: string | undefined;
}

/** What became of a write that ends a run without a finish (`completeUnderLease`, #1850). */
export enum RecordEnd {
  /** Written, with its row in the thread's status history. */
  Written = "written",
  /** Refused, nothing written: the record ended already, and the tree is still the writer's. */
  AlreadyEnded = "already-ended",
  /** Refused, nothing written: the tree is another holder's now, whatever its record says. */
  LeaseLost = "lease-lost",
}
