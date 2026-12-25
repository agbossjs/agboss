import { type Callbacks, ensureConfig } from "../langchain-adapter/runnables.js";
import { currentFrame } from "../flow/context/frame.js";
import { operationOfCaller, withOperation } from "../models/calls/operation-scope.js";
import { ChunkCounter, withChunkCounter } from "../graph/agent-loop/chunk-counter.js";
import type { ResolvedModelSettings } from "../config/types.js";
import { originalErrorOf } from "../models/transport/failed-call.js";
import { earlierUsageRecordsOf, partialUsageRecordsOf } from "./partial-usage.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { billed, trackedCall } from "./open-calls.js";
import { reportToFrame } from "./report-to-frame.js";
import { recordUsage, unpricedUsageOf, type UsageCarrier, type UsageRecord } from "./usage.js";

/**
 * A model call of a component that is not the agent loop — a judge, a router, an arbiter, a guardrail,
 * a reranker, a compaction, a file reader, an interpreter — accounted for what it spent even when it
 * fails mid-way (#1399): the provider's report if it gave one, else what was counted from the chunks
 * that came, each provider that took part under its own model and price; and, when a fallback answered
 * after another provider failed, what that one billed. Where the records go is the caller's `sink`.
 */

type Settings = Pick<ResolvedModelSettings, "model" | "price" | "modelProvider" | "unpriced">;

/** What a call is made of: who it is for, its settings, what it sends, where its extra spend goes. */
export interface ChargedSpec {
  readonly caller: string;
  readonly settings: Settings;
  /** What the call sends: its text or messages (the prompt size a failed call is counted from). */
  readonly sent: unknown;
  /** Takes the records the call's own result does not carry. */
  readonly sink: (records: readonly UsageRecord[]) => void;
}

export { reportToFrame } from "./report-to-frame.js";

/**
 * The record of an answered call. One that cannot be priced (`ConfigError.ModelCost`) fails the call as it did, but its
 * provider billed it: its tokens go to the sink, unpriced, so a token budget counts them (review 0.1.4 L4).
 */
export function answeredUsageOf(
  { caller, settings, sink }: Pick<ChargedSpec, "caller" | "settings" | "sink">,
  response: UsageCarrier,
): UsageRecord {
  try {
    return recordUsage(caller, settings, response);
  } catch (error) {
    if (error instanceof ConfigError.ModelCost) sink([unpricedUsageOf(caller, settings, response)]);
    throw error;
  }
}

/**
 * Where a call's extra spend goes: the current frame's report when it has one, else — outside a step
 * (an eval run, a standalone check) — into `collected`, for the caller to account on its result (#1399).
 */
export function frameOrCollected(): {
  readonly sink: ChargedSpec["sink"];
  readonly collected: UsageRecord[];
} {
  const collected: UsageRecord[] = [];
  const sink = (records: readonly UsageRecord[]): void => {
    if (currentFrame()?.services.reportUsage === undefined) collected.push(...records);
    else reportToFrame(records);
  };
  return { sink, collected };
}

const sizeOf = (sent: ChargedSpec["sent"]): number =>
  typeof sent === "string" ? sent.length : JSON.stringify(sent).length;

/**
 * `call` with a chunk counter among its callbacks. Its answer is returned as it is — the sink gets
 * what the providers that failed before the answering one billed; a failure is rethrown as it is —
 * after the sink got what it spent. A run that ends before the answer leaves it under way (`open-calls.ts`, #1872).
 */
export function chargedCall<T extends { readonly response_metadata?: unknown }>(
  given: ChargedSpec,
  call: (callbacks: Callbacks) => Promise<T>,
  callbacks?: Callbacks,
): Promise<T> {
  const { caller, settings } = given;
  const sink = (records: readonly UsageRecord[]): void => {
    billed(records, given.sink);
  };
  const asked = { caller, model: settings.model, provider: settings.modelProvider };
  return trackedCall(asked, () => accountedCall({ ...given, sink }, call, callbacks));
}

async function accountedCall<T extends { readonly response_metadata?: unknown }>(
  spec: ChargedSpec,
  call: (callbacks: Callbacks) => Promise<T>,
  callbacks: Callbacks | undefined,
): Promise<T> {
  const counter = new ChunkCounter();
  const chars = sizeOf(spec.sent);
  try {
    // the call keeps the callbacks it would have inherited (the trace, the stream), the counter beside them
    const inherited = callbacks ?? ensureConfig().callbacks;
    // what the call is for is its caller's: a judge, a reranker, a compaction are not the agent's own call (#1691)
    const answer = await withOperation(operationOfCaller(spec.caller), () =>
      call(withChunkCounter(inherited, counter)),
    );
    // a metadata that is no record carries no mark: `fallbackMarkOf` reads it as none
    const metadata = answer.response_metadata as Readonly<Record<string, unknown>> | undefined;
    const earlier = earlierUsageRecordsOf(spec.caller, spec.settings, metadata, chars);
    if (earlier.length > 0) spec.sink(earlier);
    return answer;
  } catch (error) {
    const spent = partialUsageRecordsOf(spec.caller, spec.settings, error, {
      requestChars: chars,
      answerChars: counter.chars,
    });
    if (spent.length > 0) spec.sink(spent);
    throw originalErrorOf(error);
  }
}
