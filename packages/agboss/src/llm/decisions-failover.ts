import { StepLocal } from "../core/step-local.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { fallbackHopsOf } from "../models/fallback-chain.js";
import { isFailoverError } from "../models/failover-error.js";
import type { ModelProviderType } from "../models/model-provider.decorator.js";
import type { RegisteredModelProvider } from "../models/resolve.js";
import type { ProviderConnection } from "../models/handler.js";
import { failedCallWith, type BilledDecision } from "../models/transport/failed-call.js";
import { billedSpendsOf, hearingRetries } from "../models/transport/billed-answer.js";
import type { JevDecisionRequest } from "./jev-client.js";

/**
 * A decision call down its provider's fallback chain (#1313d, #1313c): the provider asked first; when
 * the call fails for the provider's own reasons (its breaker open, a timeout, a 429, a 5xx, a
 * refused credential — `isFailoverError`), the next provider of the chain is asked, for its mapped
 * model. A request the provider refused, or a caller's cancel, is the call's answer. Each provider
 * is asked once under its own price, timeout, retry and breaker; the answer is marked with who gave
 * it (`servedDecisionOf`), so the call is recorded under that provider. A provider that failed
 * without an answer billed nothing that is known; one whose answer broke off was billed, and its share is kept.
 */

/** Who answered a decision: the provider's `name` and the model it was asked for. */
export interface DecisionServer {
  readonly provider: string;
  readonly model: string;
}

/** Who is sent a decision, hop by hop: the primary, then each fallback that is asked (#1703 audit). */
const sends = new StepLocal<(hop: DecisionServer) => void>();

/** Runs `work` telling `observer` of every provider and model the decision's request is sent to. */
export const observingSends = <TResult>(
  observer: (hop: DecisionServer) => void,
  work: () => Promise<TResult>,
): Promise<TResult> => sends.run(observer, work);

/** Who answered, and what the providers that failed before it were billed. */
export interface ServedDecision extends DecisionServer {
  readonly earlier: readonly BilledDecision[];
}

const served = new WeakMap<object, ServedDecision>();

/** Who answered `raw`, when a fallback did or an attempt before the answer was billed (else the primary's, as it is). */
export const servedDecisionOf = (raw: unknown): ServedDecision | undefined =>
  typeof raw === "object" && raw !== null ? served.get(raw) : undefined;

/** One provider's way to answer a decision. */
export type DecideOn = (
  provider: RegisteredModelProvider,
  request: JevDecisionRequest,
) => Promise<unknown>;

/** A provider's `decide` over its connection: how one provider answers a decision. */
export const decideThrough =
  (connectionFor: (provider: RegisteredModelProvider) => ProviderConnection): DecideOn =>
  (provider, decision) => {
    const { handler } = provider;
    const connection = connectionFor(provider);
    if (handler?.decide !== undefined) return handler.decide({ ...decision, connection });
    throw new ConfigError.ModelProvider({ message: `${provider.options.name} does not decide` });
  };

/** What decides, and which providers of the chain there are. */
interface ChainParts {
  readonly registeredFor: (cls: ModelProviderType) => RegisteredModelProvider;
  readonly decideOn: DecideOn;
  readonly signal?: AbortSignal | undefined;
}

/** What `hop` was billed before it failed: it answered 2xx, and the answer broke off (review 0.1.4 M2). */
function sharesOf(error: unknown, hop: DecisionServer): readonly BilledDecision[] {
  return billedSpendsOf(error).map((spend) => ({ ...hop, spend }));
}

/** `ask` of `hop`: the answer marked with who gave it (a fallback) and what every attempt before it was billed. */
async function askedOf(
  hop: DecisionServer,
  ask: () => Promise<unknown>,
  before?: readonly BilledDecision[],
): Promise<unknown> {
  sends.getStore()?.(hop);
  const { answer, retried } = await hearingRetries(ask);
  const earlier = [...(before ?? []), ...retried.map((spend) => ({ ...hop, spend }))];
  const isMarked = before !== undefined || earlier.length > 0;
  if (isMarked && typeof answer === "object" && answer !== null)
    served.set(answer, { ...hop, earlier });
  return answer;
}

/** `request` asked of `primary`, then of each provider of its fallback chain, until one answers. */
export async function decideDownChain(
  primary: RegisteredModelProvider,
  request: JevDecisionRequest,
  parts: ChainParts,
): Promise<unknown> {
  const hops = fallbackHopsOf(primary.type, request.model);
  const asked = { provider: primary.options.name, model: request.model };
  try {
    return await askedOf(asked, () => parts.decideOn(primary, request));
  } catch (error) {
    if (hops.length === 0 || !isFailoverError(error, parts.signal)) throw error;
    return decideOnHops(hops, request, parts, { error, earlier: sharesOf(error, asked) });
  }
}

async function decideOnHops(
  hops: ReturnType<typeof fallbackHopsOf>,
  request: JevDecisionRequest,
  parts: ChainParts,
  failed: { readonly error: unknown; readonly earlier: readonly BilledDecision[] },
): Promise<unknown> {
  let last = failed.error;
  const earlier = [...failed.earlier];
  for (const hop of hops) {
    const server = { provider: hop.options.name, model: hop.model };
    try {
      return await askedOf(
        server,
        () =>
          parts.decideOn(parts.registeredFor(hop.cls as ModelProviderType), {
            ...request,
            model: hop.model,
          }),
        earlier,
      );
    } catch (error) {
      last = error;
      earlier.push(...sharesOf(error, server));
      if (!isFailoverError(error, parts.signal)) break;
    }
  }
  throw earlier.length === 0 ? last : failedCallWith(last, { decisions: earlier });
}
