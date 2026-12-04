import {
  Action,
  ApplicationContext,
  ExecutionContext,
  Idempotency,
  OutboundRecovery,
  Reconciliation,
  type OutboundCallLookup,
  type Tracked,
} from "../../../index.js";
import { hours, type Milliseconds, seconds } from "../../../units/index.js";
import { FaultPayment, REFUSED_ANSWER } from "../pod-protocol.js";
import { whereOf } from "./order.actions.js";
import { FaultChargeDto, FaultOrderDto, FaultPaymentDto } from "./order.dto.js";
import { FaultPodLink, FaultStepPoint } from "./pod-link.js";
import { isUnknownOutcome } from "./unknown-outcome.js";

/**
 * The fault fixture's payment (#484): a call that leaves the system (`Idempotency.sendOnce`) to the
 * test's payment gateway, under the order's business key (`order:<id>`, #508) — one payment per
 * order, whatever tree pays it. The gateway lives in the test's process: a pod killed after its
 * request reached it and before its answer came back left a pending intent that the next caller
 * reconciles — by the order's reference, or (#658: a gateway with no lookup) by replaying the key
 * inside the retention the call declares. Every error the gateway answers is of unknown outcome
 * (#657) unless the order's payment is the sabotage that takes each for a definite failure.
 */

/** The gateway's answer: the payment's id. */
interface PaymentReceipt {
  readonly paymentId: string;
}

/** What the gateway's lookup found, as a reconciliation. */
const reconciliationOf = (found: unknown): Reconciliation<PaymentReceipt> =>
  typeof found === "object" && found !== null && "paymentId" in found
    ? Reconciliation.completed({ paymentId: String(found.paymentId) })
    : Reconciliation.notExecuted();

/** The amount every fixture order pays. */
export const FAULT_ORDER_AMOUNT = 10;

/**
 * The key retention a replay-only payment declares (#658): shorter than any takeover, which waits
 * for a lease to expire — so a pending call reconciled by another pod is always past it.
 */
export const FAULT_REPLAY_KEY_RETENTION = seconds(1);

/** The attempt bound of a payment: below the replay-only key retention, so a crash can be reconciled inside it. */
const FAULT_PAYMENT_TIMEOUT = 500 as Milliseconds;

/** The order's `payment` text as the pod's enum. */
const PAYMENT_OF: Readonly<Record<FaultOrderDto["payment"], FaultPayment>> = {
  lookup: FaultPayment.Lookup,
  "replay-only": FaultPayment.ReplayOnly,
  "replay-only-trusted-as-lookup": FaultPayment.ReplayOnlyTrustedAsLookup,
  "every-error-definite": FaultPayment.EveryErrorDefinite,
  "unknown-as-not-sent": FaultPayment.UnknownAsNotSent,
};

/** What a payment declares beside its send, by how it talks to the gateway: how definite a failure is. */
const isDefiniteOf =
  (payment: FaultPayment) =>
  (error: unknown): boolean =>
    // #928 s21e: a refusal is the one error the fixture takes for definite (its text, as the pod hears it)
    payment === FaultPayment.EveryErrorDefinite || String(error).includes(REFUSED_ANSWER);

/**
 * A replay-only gateway: its key replayed inside the retention it declares; the sabotage (#795)
 * trusts that replay as if it were a lookup that does not expire.
 */
const recoveryOf = (
  payment: FaultPayment,
  reconcile: (lookup: OutboundCallLookup) => Promise<Reconciliation<PaymentReceipt>>,
) =>
  payment === FaultPayment.ReplayOnly
    ? OutboundRecovery.lookupWithin(FAULT_REPLAY_KEY_RETENTION, reconcile)
    : OutboundRecovery.permanentLookup(reconcile);

const isReplayOnly = (payment: FaultPayment): boolean =>
  payment === FaultPayment.ReplayOnly || payment === FaultPayment.ReplayOnlyTrustedAsLookup;

/**
 * The sabotage of #928 (S2a): an unknown outcome taken for "not sent" — the charge sent again under
 * a new key, nothing reconciled (the first may have reached the gateway: two payments).
 */
async function sentAgain(
  link: FaultPodLink,
  idempotencyKey: string,
  orderId: string,
): Promise<{ readonly status: string; readonly result: PaymentReceipt }> {
  const call = {
    op: "charge",
    idempotencyKey: `${idempotencyKey}:again`,
    orderId,
    amount: FAULT_ORDER_AMOUNT,
  } as const;
  const answer = await link.gateway(call, new AbortController().signal);
  const paymentId =
    typeof answer === "object" && answer !== null && "paymentId" in answer
      ? String(answer.paymentId)
      : "";
  return { status: "resent", result: { paymentId } };
}

@Action({
  timeout: seconds(3600),
  name: "fault-pay-action",
  description: "Pays the order at the gateway, once per order",
  effect: "idempotent",
  input: { charge: FaultChargeDto, order: FaultOrderDto },
  output: FaultPaymentDto,
  deps: [ApplicationContext, ExecutionContext, Idempotency, FaultPodLink],
})
export class FaultPayAction {
  constructor(
    private readonly applicationContext: ApplicationContext,
    private readonly executionContext: ExecutionContext,
    private readonly idempotency: Idempotency,
    private readonly faultPodLink: FaultPodLink,
  ) {}

  async execute(input: {
    readonly charge: Tracked<FaultChargeDto>;
    readonly order: Tracked<FaultOrderDto>;
  }): Promise<FaultPaymentDto> {
    const { orderId, chargeId } = input.charge;
    const payment = PAYMENT_OF[input.order.payment];
    const { signal } = this.executionContext;
    const where = { ...whereOf(this.applicationContext, this.executionContext), orderId };
    await this.faultPodLink.atStep(FaultStepPoint.PayBefore, where, signal);
    const link = this.faultPodLink;
    const gatewayCall = (op: "charge" | "lookup", idempotencyKey: string) =>
      link.gateway({ op, idempotencyKey, orderId, amount: FAULT_ORDER_AMOUNT }, signal);
    const reconcile = async (lookup: OutboundCallLookup) => {
      if (!isReplayOnly(payment))
        return reconciliationOf(await gatewayCall("lookup", lookup.idempotencyKey));
      // no lookup at the gateway: send it again under the key, which replays the first answer
      const { attempt, attemptStartedAt, keyAge } = lookup;
      link.emit("reconciling", { ...where, attempt, keyAge, attemptStartedAt });
      return Reconciliation.notExecuted();
    };
    const outcome = await this.idempotency
      .sendOnce<{ orderId: string }, PaymentReceipt>({
        name: "pay",
        key: `order:${orderId}`,
        target: "fault-gateway",
        operation: "charge",
        request: { orderId },
        timeout: FAULT_PAYMENT_TIMEOUT,
        ttl: hours(24),
        send: async (call) => {
          const answer = await gatewayCall("charge", call.idempotencyKey);
          return { paymentId: (answer as PaymentReceipt).paymentId };
        },
        recovery: recoveryOf(payment, reconcile),
        ...(payment === FaultPayment.ReplayOnly
          ? {}
          : { isDefiniteFailure: isDefiniteOf(payment) }),
      })
      .catch(async (error: unknown) => {
        if (payment === FaultPayment.UnknownAsNotSent && isUnknownOutcome(error))
          return sentAgain(link, this.executionContext.step.idempotencyKey, orderId);
        link.emit("pay-failed", { ...where, error: error instanceof Error ? error.name : "" });
        throw error;
      });
    link.emit("paid", { ...where, status: outcome.status, paymentId: outcome.result.paymentId });
    await link.atStep(FaultStepPoint.PayAfter, where, signal);
    return { orderId, chargeId, paymentId: outcome.result.paymentId };
  }
}
