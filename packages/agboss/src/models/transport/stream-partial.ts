import type { Usd } from "../../units/index.js";
import type { TokenUsage } from "../../finops/usage.js";
import type { ModelCost } from "../cost.js";
import { factOf, failedCallWith } from "./failed-call.js";

/**
 * What a call that failed after its provider billed it had used (#1399), as the provider reported it. It travels
 * on an error of the call's own (`failed-call.ts`), the original failure its cause, to the one place that
 * records the spend of a call.
 */
export interface PartialSpend {
  readonly usage: TokenUsage;
  readonly cost?: Usd | undefined;
  /** Of the cache writes in `usage`, those kept for an hour (Anthropic): priced apart. */
  readonly cacheWrite1hTokens?: number | undefined;
  /** The provider reported no usage: the tokens are an estimate, recorded as one (`CostSource.Estimated`). */
  readonly isEstimated?: true | undefined;
}

/** This call's own error, carrying the spend of `error`: never `error` itself, which other calls may share. */
export const withPartialSpend = (error: unknown, spend: PartialSpend): Error =>
  failedCallWith(error, { spend });

/** The partial spend of a failed call: the error's, or that of one of its causes. */
export const partialSpendOf = (error: unknown): PartialSpend | undefined => factOf(error, "spend");

/** Who served a call that fell back: its provider, the model it was asked for, its price table. */
export interface FallbackServer {
  readonly provider: string;
  readonly model: string;
  readonly cost: ModelCost | undefined;
}

/**
 * What a provider that failed before another answered had spent: the usage it reported, else the
 * characters it streamed (counted). `server` is who it was — absent, the call's own provider.
 */
export interface EarlierShare {
  readonly server?: FallbackServer | undefined;
  readonly reported?: PartialSpend | undefined;
  readonly chars: number;
}

/** What a fallback chain leaves on a failed call: who was serving it, and the shares of those before. */
export interface FailoverTrace {
  readonly server: FallbackServer;
  readonly earlier: readonly EarlierShare[];
}

/** This call's own error, marked with the provider that was serving when it failed and the earlier failed shares. */
export const withFailoverTrace = (error: unknown, trace: FailoverTrace): Error =>
  failedCallWith(error, { trace });

/** The failover trace of a failed call: the error's, or one of its causes'. */
export const failoverTraceOf = (error: unknown): FailoverTrace | undefined =>
  factOf(error, "trace");
