import type { Clock } from "../../infrastructure/clock.js";
import type { Usd } from "../../units/index.js";
import type { accept } from "./a2a-accept.js";
import type { activatedMeshOf } from "./a2a-activation.js";
import type { Wire } from "./a2a-card-cache.js";
import {
  chargedOf,
  recordRefused,
  refusedCall,
  settledChargeOf,
  settledPeerOf,
} from "./a2a-charges.js";
import type { A2AClientCall, Settled } from "./a2a-client-options.js";
import { waitedOf } from "./a2a-client-reads.js";
import type { Task } from "@a2a-js/sdk";

/** Charges, waits, and settles an accepted A2A call (or handles a refused one). */
export async function settleAccepted(ctx: {
  readonly accepted: Awaited<ReturnType<typeof accept>>;
  readonly call: A2AClientCall;
  readonly wire: Wire;
  readonly activation: ReturnType<typeof activatedMeshOf>["activation"];
  readonly clock: Clock;
  readonly agent: string;
  readonly peerName: string;
  readonly price: Usd | undefined;
  readonly read: (taskId: string) => Promise<Task>;
}): Promise<Settled> {
  const { accepted, call, wire, activation, clock, agent, peerName, price, read } = ctx;
  const charged = chargedOf(accepted, clock);
  const charge = () => {
    activation.charge(price, charged);
  };
  if (accepted.isRefused) {
    return refusedCall({
      agent,
      taskId: accepted.taskId,
      read,
      charge,
      record: () => {
        recordRefused(activation, accepted, peerName);
      },
    });
  }
  charge();
  const task = await waitedOf({ agent, wire, accepted, clock, call });
  activation.settle(task ?? accepted.message, price, settledChargeOf(charged, clock));
  return { accepted, task, peer: settledPeerOf(activation, accepted, peerName) };
}
