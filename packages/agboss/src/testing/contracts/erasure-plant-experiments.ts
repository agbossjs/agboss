import type { CanaryLedger, ErasureStores, Subject } from "./erasure-data.js";
import type { LateWriter } from "./erasure-late.js";
import { pinOf } from "./experiment-data.js";

/** The sticky pin of the subject's thread (#1665), its variant a canary: the pin goes with the thread, its owner or its tenant. */
export async function plantStickyPin(
  stores: ErasureStores,
  subject: Subject,
  ledger: CanaryLedger,
  field = "experiments.pin",
): Promise<void> {
  const { tenantId, ownerId, threadId, rootExecutionId } = subject;
  await stores.experiments?.pin(
    pinOf(threadId, ledger.of(subject, field), { tenantId, ownerId, threadId }),
    { rootExecutionId, ownerId, threadId },
  );
}

/** A router frozen between its choice of a variant and the pin's write. */
export const EXPERIMENT_LATE_WRITERS: readonly LateWriter[] = [
  {
    name: "a sticky pin of an experiment",
    run: ({ stores, subject, ledger }) =>
      plantStickyPin(stores, subject, ledger, "experiments.latePin"),
  },
];
