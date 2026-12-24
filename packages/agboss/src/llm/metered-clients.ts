import type { CallMeters } from "../metrics/call-meters.js";
import { measuredCall } from "../models/calls/metered-call.js";
import { meteredChat } from "../models/calls/metered-chat.js";
import type { DecideOn } from "./decisions-failover.js";
import type { ChatOf } from "./provider-fallback.js";

/**
 * The clients of a provider counted on its instance's meters (#1612): `meters` is read at each call, so a client
 * made before the instance attached them is counted from then on; none (no `meterProvider`): nothing is counted.
 */

/** Every chat model — a primary and each fallback hop — counts its own calls, under the provider and model serving it. */
export const meteredChatOf =
  (chatOf: ChatOf, meters: () => CallMeters | undefined): ChatOf =>
  (provider, settings) =>
    meteredChat(
      chatOf(provider, settings),
      { provider: provider.options.name, model: settings.model },
      meters,
    );

/** Each provider a decision is asked of — the primary, then a fallback — is its own counted call. */
export const meteredDecideOn =
  (decideOn: DecideOn, meters: () => CallMeters | undefined): DecideOn =>
  (provider, request) => {
    const live = meters();
    return live === undefined
      ? decideOn(provider, request)
      : measuredCall(live, { provider: provider.options.name, model: request.model }, () =>
          decideOn(provider, request),
        );
  };
