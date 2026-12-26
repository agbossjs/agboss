import { outboundTwoLeasesCases } from "./step-of-two-leases.cases.js";
import { registerContract } from "./define.js";
import { optOutOf, type FencingContractOptions, type OptOut } from "./fencing-gate.js";
import { outboundAttemptCases } from "./outbound-call-attempt.cases.js";
import { outboundCancelCases } from "./outbound-call-cancel.cases.js";
import { outboundUndoStopCases } from "./outbound-call-begun-undo.cases.js";
import { outboundCancelRetentionCases } from "./outbound-call-cancel-retention.cases.js";
import { outboundExpiryCases } from "./outbound-call-expiry.cases.js";
import { outboundKeyTextCases } from "./outbound-call-key-text.cases.js";
import { outboundLeaseRaceCases } from "./outbound-call-lease.cases.js";
import { outboundLateWriteCases } from "./late-write-after-gc.cases.js";
import { outboundRolloutCases } from "./outbound-call-rollout.cases.js";
import { outboundBusinessKeyCases } from "./outbound-call-business.cases.js";
import { outboundRaceCases, ROUNDS } from "./outbound-call-race.cases.js";
import type { OutboundCallTarget } from "./outbound-call-data.js";
import { outboundListingCases, outboundRefusalCases } from "./outbound-call-refusal.cases.js";
import { outboundPagingCases } from "./outbound-call-paging.cases.js";
import { outboundUndoCases } from "./outbound-call-undo.cases.js";
import { outboundSettleCases } from "./outbound-call-settle.cases.js";
import { outboundSettleRaceCases } from "./outbound-call-settle-race.cases.js";
import { outboundCostCases } from "./outbound-call-cost.cases.js";
import { outboundPendingCounterCases } from "./outbound-call-pending-counters.cases.js";
import { outboundTextCases } from "./outbound-call-text.cases.js";
import { outboundTimeCases } from "./outbound-call-time.cases.js";
import { outboundWriteCases } from "./outbound-call-write.cases.js";
import type { ContractTarget } from "./instance-context.js";

export type { OutboundCallTarget } from "./outbound-call-data.js";

/**
 * `OutboundCallRepository` (#505): the intents of calls that leave the system, one per key — saved
 * `Pending` once (a second save refused, two instances racing record one), read back by any
 * instance and the holder of a newer lease, completed, failed and made pending again — a new
 * attempt only from the state its caller read (a compare-and-set, one winner); every fenced
 * method refused for a stale token, a released or an expired lease, changing nothing; listed by
 * tree and by status in the order recorded; removed by the retention cutoff on the `Clock` once
 * ended, never while pending; under a business key (#508) one intent per tenant, name and key; each
 * attempt's start and its read on the store's clock (#658: what a `reconcile` is told); found by the
 * key it was sent with and settled outside its lease, one winner of every race (#1843). A
 * store that opts out of the atomic lease check passes none of the fencing cases (#543): they fail
 * with `StoreConformanceError`, or are skipped under `acceptWithoutDoubleChargeProtection: true`,
 * and the suite then shows `gives NO double-charge protection …` as a passing case of its own.
 */
export function outboundCallContract(
  target: ContractTarget<OutboundCallTarget>,
  options: FencingContractOptions = {},
): void {
  registerOutboundCallContract(target, optOutOf(options, true));
}

/** The outbound-call suite, its opt-out shown by it or (`storeConformance`) by the set's suite. */
export function registerOutboundCallContract(
  target: ContractTarget<OutboundCallTarget>,
  optOut: OptOut,
): void {
  registerContract(
    "outbound call contract",
    target,
    [
      outboundWriteCases(),
      outboundRefusalCases(),
      outboundListingCases(),
      outboundPagingCases(),
      outboundAttemptCases(),
      outboundTextCases(),
      outboundBusinessKeyCases(),
      outboundRolloutCases(),
      outboundKeyTextCases(),
      outboundUndoCases(),
      outboundRaceCases(),
      outboundLeaseRaceCases(),
      outboundTwoLeasesCases(),
      outboundExpiryCases(),
      outboundTimeCases(),
      outboundCancelCases(),
      outboundUndoStopCases(),
      outboundCancelRetentionCases(),
      outboundSettleCases(),
      outboundSettleRaceCases(ROUNDS),
      outboundCostCases(),
      outboundPendingCounterCases(),
      outboundLateWriteCases(),
    ],
    (stores) => stores.calls.ping(),
    { storeOf: (stores) => stores.calls, ...optOut },
  );
}
