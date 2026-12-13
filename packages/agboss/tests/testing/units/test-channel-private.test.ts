/**
 * #1565: `testUnit(Channel)` hands the channel out with `poll` under the read-only effect guard — and every method, `poll`
 * included, runs on the channel itself, so a JavaScript `#private` member of its class (not on the guard's proxy) works.
 */
import { describe, expect, it } from "vitest";
import type { ChannelAsk, ChannelPollAsk } from "../../../src/channels/channel-handler.js";
import { ChannelOutcome } from "../../../src/channels/channel-outcome.js";
import { Channel } from "../../../src/index.js";
import { testUnit } from "../../../src/testing/index.js";
import { days, minutes, seconds } from "../../../src/units/index.js";
import { PolledRefundToolApproval } from "../../channels/poll-actor.fixture.js";

@Channel({
  name: "private-state-channel",
  description: "Counts what it sent in a #private field",
  target: PolledRefundToolApproval,
  ttl: days(1),
  timeout: seconds(15),
  pollInterval: minutes(2),
})
class PrivateStateChannel {
  #sent = 0;

  send(
    _ask: ChannelAsk<PolledRefundToolApproval>,
  ): Promise<ChannelOutcome<PolledRefundToolApproval>> {
    this.#sent += 1;
    return Promise.resolve(
      ChannelOutcome.awaitReply({ externalRef: `card-${String(this.#sent)}` }),
    );
  }

  poll(_ask: ChannelPollAsk<PolledRefundToolApproval>): Promise<unknown> {
    return Promise.resolve(this.#count());
  }

  sentCount(): number {
    return this.#count();
  }

  #count(): number {
    return this.#sent;
  }
}

describe("#1565: a channel under testUnit keeps its #private members", () => {
  it("send, poll and a plain method all reach the #private field and its #private method", async () => {
    const unit = testUnit(PrivateStateChannel);

    const sent = await unit.run((channel) =>
      channel.send({ pauseId: "p-1", input: {}, trail: [] } as never),
    );
    const polled = await unit.run((channel) => channel.poll({} as never));
    const counted = await unit.run((channel) => channel.sentCount());

    expect(sent.output).toMatchObject({ externalRef: "card-1" });
    expect(polled.output).toBe(1);
    expect(counted.output).toBe(1);
  });
});
