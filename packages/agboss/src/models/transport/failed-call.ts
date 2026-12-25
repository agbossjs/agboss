import { errorChainOf } from "../../core/error-causes.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { FailoverTrace, PartialSpend } from "./stream-partial.js";

/** What a failed call hands to the place that records its spend. */
export interface FailedCallFacts {
  /** What the provider billed before the call failed (#1399). */
  readonly spend?: PartialSpend | undefined;
  /** What the attempts before the last one were billed: each answered 2xx, broke off, and was made again. */
  readonly retried?: readonly PartialSpend[] | undefined;
  /** Who was serving a call that fell back, and what those before it had spent. */
  readonly trace?: FailoverTrace | undefined;
  /** The spend of a failed embedding call, priced by the gateway, attempt by attempt (review 0.1.4 I-4, M1). */
  readonly embeddings?: readonly UsageRecord[] | undefined;
  /** The spend of a failed decision call, priced by the gateway (review 0.1.4 M2). */
  readonly billed?: UsageRecord | undefined;
  /** The providers of a decision's chain that were billed before the call failed, in the order they were asked. */
  readonly decisions?: readonly BilledDecision[] | undefined;
}

/** A provider asked for a decision whose answer broke off, and what it was billed (review 0.1.4 M2). */
export interface BilledDecision {
  readonly provider: string;
  readonly model: string;
  readonly spend: PartialSpend;
}

/** The errors this module made — one per failed call, never one a call was given — with what each carries. */
const carriers = new WeakMap<
  Error,
  { readonly original: unknown; readonly facts: FailedCallFacts }
>();

/**
 * An error of ONE failed call, the failure itself its `cause`. A spend is never kept under the failure: `close()`
 * aborts every running call with one `signal.reason`, so calls of several tenants fail with the same object, and the
 * spend would be billed to whichever of them read it last (review 0.1.4 B2, H3). It is of the failure's class with
 * its fields, so an abort still reads as an abort and a `BedrockError` as a `BedrockError`. `name`, `message`, `code`
 * and `stack` are copied by value: their getters refuse any object but the one they were made for.
 */
function carrierOver(original: unknown): Error {
  if (!(original instanceof Error)) return new Error(String(original), { cause: original });
  const fields: PropertyDescriptorMap = Object.getOwnPropertyDescriptors(original);
  for (const key of ["name", "message", "code", "stack"])
    if (key in original) {
      const value: unknown = Reflect.get(original, key);
      fields[key] = { value, configurable: true };
    }
  fields.cause = { value: original, configurable: true };
  return Object.create(Object.getPrototypeOf(original) as object, fields) as Error;
}

/** A fresh error for this call that carries `facts` besides those `error` already carries. */
export function failedCallWith(error: unknown, facts: FailedCallFacts): Error {
  const known = error instanceof Error ? carriers.get(error) : undefined;
  const original = known === undefined ? error : known.original;
  const carrier = carrierOver(original);
  carriers.set(carrier, { original, facts: { ...known?.facts, ...facts } });
  return carrier;
}

/** The failure as it was thrown, without what it carries: what the caller of a call sees. */
export function originalErrorOf(error: unknown): unknown {
  const known = error instanceof Error ? carriers.get(error) : undefined;
  return known === undefined ? error : known.original;
}

/** The fact `name` a failed call carries: the error's own, or that of one of its causes. */
export function factOf<K extends keyof FailedCallFacts>(
  error: unknown,
  name: K,
): FailedCallFacts[K] | undefined {
  for (const cause of errorChainOf(error, { limit: Number.POSITIVE_INFINITY })) {
    const found = carriers.get(cause)?.facts[name];
    if (found !== undefined) return found;
  }
  return undefined;
}
