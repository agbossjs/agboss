import { randomUUID } from "node:crypto";
import { serviceUsageOf } from "../components/spend-recorder.js";
import type { UsageRecord } from "../finops/usage.js";
import { isFiniteNumber } from "../graph/count-limit.js";
import type {
  OutboundCallClaim,
  OutboundCallCost,
  OutboundCallRecord,
} from "../infrastructure/outbound-call-record.js";
import { ttlProblemOf } from "../storage/ttl-problem.js";
import { Ttl, usd, type Usd } from "../units/index.js";
import { refused } from "./outbound-call-defaults.js";
import type { CallRun } from "./outbound-call-parts.js";
import type { IdempotencySendOptions, OutboundCallRun } from "./outbound-call-types.js";

/** Internal price-booking policy attached to an outbound call's options (e.g. A2A shares its `a2a:<messageId>:price` id). */
export interface PricePolicy {
  readonly ledgerId: (idempotencyKey: string) => string;
  readonly service: string;
  readonly isUncharged?: ((result: unknown) => boolean) | undefined;
}

const pricePolicies = new WeakMap<object, PricePolicy>();

/** Attaches an internal `PricePolicy` to a `sendOnce` options object without changing the public options shape. */
export function withPricePolicy<TOptions extends object>(
  options: TOptions,
  policy: PricePolicy,
): TOptions {
  pricePolicies.set(options, policy);
  return options;
}

/** Reads the internal `PricePolicy` attached to a `sendOnce` options object, if any. */
export const pricePolicyOf = (options: object): PricePolicy | undefined =>
  pricePolicies.get(options);

/** Validates the scalar options of `Idempotency.sendOnce` including `costPerCall` (#1843). */
export function assertValidSendOptions<TRequest, TResult>(
  options: IdempotencySendOptions<TRequest, TResult>,
  timeoutProblem: string | undefined,
  ttl: IdempotencySendOptions<TRequest, TResult>["ttl"],
  send: unknown,
  target: unknown,
): void {
  if (timeoutProblem !== undefined) throw refused("sendOnce", timeoutProblem);
  const ttlProblem = ttl === Ttl.Forever ? undefined : ttlProblemOf(ttl, true);
  if (ttlProblem !== undefined) throw refused("sendOnce", `ttl ${ttlProblem}`);
  if (typeof send !== "function") throw refused("sendOnce", "send is not a function");
  if (typeof target !== "string" || target.length === 0)
    throw refused("sendOnce", "target is not a name");
  if (
    options.costPerCall !== undefined &&
    (!isFiniteNumber(options.costPerCall) || options.costPerCall < 0)
  )
    throw refused("sendOnce", "costPerCall is not a finite number of dollars from 0");
}

/** Spreads an options object's declared price and attached policy onto an `OutboundCallRun` (#1843). */
export function priceRunFieldsOf<TRequest, TResult>(
  options: object,
  costPerCall: Usd | undefined,
): Pick<
  OutboundCallRun<TRequest, TResult>,
  "costPerCall" | "priceLedgerId" | "priceService" | "isUncharged"
> {
  const policy = pricePolicyOf(options);
  return {
    ...(costPerCall === undefined ? {} : { costPerCall }),
    ...(policy === undefined
      ? {}
      : {
          priceLedgerId: policy.ledgerId,
          priceService: policy.service,
          isUncharged: policy.isUncharged,
        }),
  };
}

/**
 * Builds and books a call's declared price reservation (#1843). A call with `costPerCall > 0` reserves that amount
 * against the execution's budget counters while pending, books it ONCE under the `ledgerId` its record keeps when executed,
 * and releases the reservation when not executed (or uncharged).
 */

/**
 * The ledger id of a call's declared price: minted once, for its record, and read from there by whoever books it. The key
 * alone does not name a payment: a business key is sent again once its record's `ttl` is over.
 */
const mintedPriceLedgerId = (idempotencyKey: string): string =>
  `outbound:${idempotencyKey}:${randomUUID()}:price`;

/** The cost metadata to record with a new outbound call intent; `undefined` when unpriced or $0. */
export function callCostOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
): OutboundCallCost | undefined {
  const price = run.options.costPerCall;
  const amount = price ?? Number.NaN;
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  const counters = run.frame.services.countersNow?.(run.parts.clock.now()) ?? [];
  const ledgerId =
    run.options.priceLedgerId?.(run.idempotencyKey) ?? mintedPriceLedgerId(run.idempotencyKey);
  const service = run.options.priceService ?? `outbound:${run.options.target}`;
  return { usd: usd(amount), ledgerId, service, counters };
}

/**
 * Reserves `cost` locally before the attempt is recorded or claimed; what it returns undoes it, for an attempt that was not:
 * the reservation of whoever made it instead stays.
 */
export function reserveCallCost<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  cost: OutboundCallCost | undefined,
): () => void {
  const undo =
    cost === undefined
      ? undefined
      : run.frame.services.reserveBudget?.(run.idempotencyKey, cost.usd, cost.counters);
  return undo ?? (() => undefined);
}

/**
 * The price of the next attempt of `found` (#1843): what the call costs now, in the counters of the execution that makes it.
 * While an earlier attempt may have arrived a price it had stays when the call declares none any more; else `null` takes it away.
 * The record is one payment whichever attempt made it: its ledger id stays.
 */
export function nextCostOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  isEarlierUnknown: boolean,
): Pick<OutboundCallClaim, "cost"> {
  const { cost: before } = found;
  const now = callCostOf(run);
  if (now !== undefined) return { cost: { ...now, ledgerId: before?.ledgerId ?? now.ledgerId } };
  if (before === undefined) return {};
  return { cost: isEarlierUnknown ? before : null };
}

/** Releases the local/cached reservation for `run` (after booking, failure, or aborted save). */
export function releaseCallCost<TRequest, TResult>(run: CallRun<TRequest, TResult>): void {
  run.frame.services.releaseBudgetReservation?.(run.idempotencyKey);
}

/**
 * Books a completed call's declared price once via the frame's `reportUsage`, unless uncharged.
 * Releases the local/cached reservation right before, in the same tick: a report checks the budgets at once, and a price
 * both reserved and spent would stop the branches beside this one.
 */
export function bookCallCost<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  cost: OutboundCallCost | undefined,
  result: unknown,
  madeAt: Date,
): void {
  if (cost === undefined) return;
  releaseCallCost(run);
  if (run.options.isUncharged?.(result) === true) return;
  run.frame.services.reportUsage?.(priceUsageOf(cost, madeAt));
}

const priceUsageOf = (cost: OutboundCallCost, madeAt: Date): UsageRecord => ({
  ...serviceUsageOf({ service: cost.service, cost: usd(cost.usd) }),
  ledgerKey: { id: cost.ledgerId, madeAt },
});

/**
 * `bookCallCost` of a call found completed (#1843): whoever made it has booked it, or died just before. It is put in the
 * ledger first, to the counters it was reserved in, and reported as spend that is there: never beside a counter that holds it.
 * `bookOnce` gives the reservation back as it counts the price: no moment has neither, and none has both.
 */
export async function bookReplayedCost<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  cost: OutboundCallCost | undefined,
  result: unknown,
  madeAt: Date,
): Promise<void> {
  const { bookOnce, reportUsage } = run.frame.services;
  if (cost === undefined || bookOnce === undefined || run.options.isUncharged?.(result) === true) {
    bookCallCost(run, cost, result, madeAt);
    return;
  }
  // booked first: a frame that takes no reports still pays
  const kept = await bookOnce(priceUsageOf(cost, madeAt), cost.counters, run.idempotencyKey);
  reportUsage?.(kept);
}
