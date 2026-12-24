import { z } from "zod";
import { factOf, failedCallWith } from "../models/transport/failed-call.js";
import type { PartialSpend } from "../models/transport/stream-partial.js";
import { NO_PROVIDER } from "./no-provider.js";
import { usd } from "../units/index.js";
import { CostSource } from "./cost-source.js";
import { ZERO_USAGE, type UsageRecord } from "./usage.js";

/**
 * The spend of a decision call that failed (#1399). A decision is one request and one answer, no
 * stream: once the provider answered, it billed the call, whether or not the answer fits the questions
 * asked. What it reported (`usage`) is recorded; else the tokens are estimated from the sizes of the
 * request and of the answer (4 characters a token), `CostSource.Estimated`. A call that got no answer at all (the
 * network, a refusal status) has nothing to record.
 */

const CHARS_PER_TOKEN = 4;
/** The tokens of `chars` characters, estimated. */
export const tokensOfChars = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN);

const ReportedUsage = z.object({
  model: z.string().optional(),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
      cost: z.number().nonnegative().optional(),
    })
    .optional(),
});

/** What a decision call was, for the record: its caller, its model and the provider its cascade resolved. */
export interface DecisionCall {
  readonly caller: string;
  readonly model: string;
  readonly provider?: string | undefined;
}

const sizeOf = (value: unknown): number => {
  try {
    // `undefined` and a function stringify to nothing: no `length` to read, counted as none
    return JSON.stringify(value).length;
  } catch {
    return 0;
  }
};

type Reported = NonNullable<z.infer<typeof ReportedUsage>["usage"]>;

/** The record of a call whose cost the provider reported: its tokens as it counted them. */
const reportedRecord = (base: UsageRecordBase, reported: Reported, cost: number): UsageRecord => ({
  ...base,
  inputTokens: reported.input_tokens ?? 0,
  outputTokens: reported.output_tokens ?? 0,
  costUsd: usd(cost),
  costSource: CostSource.Api,
});

type UsageRecordBase = Omit<UsageRecord, "costUsd" | "costSource">;

/** The record of a call with no reported cost: its tokens as reported, else estimated; at 0 USD until it is priced. */
function estimatedRecord(
  base: UsageRecordBase,
  reported: Reported | undefined,
  sizes: { readonly request: number; readonly response: number },
): UsageRecord {
  return {
    ...base,
    inputTokens: reported?.input_tokens ?? tokensOfChars(sizes.request),
    outputTokens: reported?.output_tokens ?? tokensOfChars(sizes.response),
    costUsd: usd(0),
    // one of the two counts estimated is an estimate
    costSource:
      reported?.input_tokens === undefined || reported.output_tokens === undefined
        ? CostSource.Estimated
        : CostSource.Unpriced,
  };
}

/**
 * The one record of a decision the provider answered and the caller could not use: the provider's
 * report (its cost is `CostSource.Api`), else the estimated tokens, `CostSource.Estimated`.
 */
export function billedDecisionRecord(
  call: DecisionCall,
  request: unknown,
  response: unknown,
): UsageRecord {
  const parsed = ReportedUsage.safeParse(response);
  const data = parsed.success ? parsed.data : undefined;
  const base = {
    caller: call.caller,
    model: data?.model ?? call.model,
    ...ZERO_USAGE,
    provider: call.provider ?? NO_PROVIDER,
  };
  const reported = data?.usage;
  return reported?.cost !== undefined
    ? reportedRecord(base, reported, reported.cost)
    : estimatedRecord(base, reported, { request: sizeOf(request), response: sizeOf(response) });
}

/** The record of a decision that failed after its provider answered 2xx: what the failed call carries, unpriced. */
export const partialDecisionRecord = (call: DecisionCall, spend: PartialSpend): UsageRecord => ({
  caller: call.caller,
  model: call.model,
  provider: call.provider ?? NO_PROVIDER,
  ...spend.usage,
  costUsd: usd(0),
  costSource: spend.isEstimated === true ? CostSource.Estimated : CostSource.Unpriced,
});

/** An error of this one decision call, carrying the record of what it spent: never `error` itself (review 0.1.4 B2). */
export const withDecisionSpend = (error: unknown, record: UsageRecord): Error =>
  failedCallWith(error, { billed: record });

/** The record a failed decision call carries: the error's, or one of its causes'. */
export const decisionSpendOf = (error: unknown): UsageRecord | undefined => factOf(error, "billed");
