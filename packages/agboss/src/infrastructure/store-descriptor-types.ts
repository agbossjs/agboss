import type { LeaseCheck } from "./execution-lease-contract.js";

/**
 * What a store class declares about its rows (#526, #825: `static store`, one descriptor in place of
 * separate statics) — read by assembly, `storeConformance` and the unit runners.
 */
export type StoreDescriptor = {
  /**
   * An `ExecutionHistoryRepository` (#1318): its `deleteExpired` reads the cutoff of each workflow
   * (`cutoffsByWorkflow`). Left out, an application with a `@Workflow({ historyTtl })` shorter than its
   * `retention.executionRecords` does not assemble on the store (`[store.history-ttl-unsupported]`).
   */
  readonly sweepsByWorkflow?: true;
} & (
  | {
      /**
       * The backend the store's rows live in: `"<kind>"` or `"<kind>:<database>"` — `"postgres"`,
       * `"postgres:billing"` for a second database of one kind. Two stores share one transactional
       * backend exactly when they declare the same text: a listed fenced-effect or outbound-call store
       * checks the lease in its own transaction, so its `backend` must be its lease store's
       * (`[application.store-backend-mismatch]`, `[application.store-backend-undeclared]`); a unit
       * runner holds its lease in the lease store of that backend. `undefined`: undeclared.
       */
      readonly backend: string | undefined;
      /**
       * `Atomic`: the lease is checked in the write's own transaction (the default when absent, checked at
       * assembly). A lease store has no lease to check: it leaves it out.
       */
      readonly leaseCheck?: LeaseCheck.Atomic;
      readonly leaseCheckReason?: never;
    }
  | {
      /** The backend, as in the atomic form. */
      readonly backend: string | undefined;
      /** The explicit opt-out: it names what is lost, and `leaseCheckReason` says why (Decision 104). */
      readonly leaseCheck: LeaseCheck.WithoutDoubleChargeProtection;
      /** Why this store checks the lease outside its write: required, non-empty, printed by `agboss describe`. */
      readonly leaseCheckReason: string;
    }
);
