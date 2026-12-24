import { describe, it } from "vitest";
import { TEST_START, VirtualClock } from "../clock.js";
import { FakeTransportApp } from "./channel-transport-app.js";
import { CHANNEL_TRANSPORT_CASES, type ChannelTransportCase } from "./channel-transport.cases.js";
import {
  TRANSPORT_CHANNEL,
  TransportUser,
  type ChannelTransportTarget,
} from "./channel-transport-data.js";

/**
 * `channelTransportContract(target)` (#1520): the rules every channel transport package keeps — registered as
 * `channel transport contract (<name>)`, each case on a fresh harness over the transport's own fake vendor, a fake
 * tenanted application (one delegate pause found with the `externalRef` its `send` returned, answered as the core answers)
 * and a `VirtualClock`: a tampered request 401 (or, for a vendor with a shared-secret header, a missing or wrong secret 401
 * before the body is read), an answer delivered off the pause's card refused (the binding check), a replay 401 past the window on the application's clock (or refused by its delivery id), a valid answer recorded once as the
 * verified actor with its tenant looked up, an answer refused for good acknowledged with a 2xx and nothing recorded, one the application could not record a 5xx whose
 * redelivery is recorded once — the same in the NAT-free mode, whose next round takes it —, a refused person told why, no start on an instance whose recorded answers nobody continues, nor of a listener that names no tenant, the
 * NAT-free mode doing the same with no inbound port, each lifecycle notice one vendor edit per `deliveryId` — on a second pod too, which finds the card by `event.externalRef`
 * alone, and a no-op when the pause has no ref —, and a replacing
 * send taking the old message's buttons off. A channel without a notice hook shows that case skipped, with the reason.
 *
 * `channelTransportContract({ name: "Telegram", replayWindow: minutes(5), harness: (context) => telegramHarness(context) })`
 */
export function channelTransportContract(target: ChannelTransportTarget): void {
  describe(`channel transport contract (${target.name})`, () => {
    for (const transportCase of CHANNEL_TRANSPORT_CASES)
      it(transportCase.name, async (context) => {
        await runCase(target, transportCase, (reason) => {
          context.skip(reason);
        });
      });
  });
}

/** One case on a fresh harness, closed after it. */
async function runCase(
  target: ChannelTransportTarget,
  transportCase: ChannelTransportCase,
  skip: (reason: string) => void,
): Promise<void> {
  const clock = new VirtualClock(new Date(TEST_START));
  const app = new FakeTransportApp(clock);
  const skipped = transportCase.skipWhen?.(target);
  if (skipped !== undefined) {
    skip(skipped);
    return;
  }
  const harness = await target.harness({
    app,
    clock,
    channel: TRANSPORT_CHANNEL,
    isTenantNamed: true,
  });
  try {
    app.refuse(harness.actorOf(TransportUser.Unauthorized).id);
    // what the core does when `send` returns an `externalRef`: keeps it on the pause, found with it
    app.recordExternalRef(harness.externalRef);
    const { hook } = transportCase;
    if (hook !== undefined && typeof harness.channel[hook] !== "function") {
      skip(`the channel has no ${hook}: the transport is not told of it`);
      return;
    }
    await transportCase.run({ harness, app, clock, target });
  } finally {
    await harness.close?.();
  }
}
