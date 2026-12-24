import { PayloadCodec } from "../storage/payload-codec.js";
import { CompressingCheckpointSaver } from "../app/compressing-checkpointer.js";
import { SealingCheckpointSaver } from "../app/sealed-checkpointer.js";
import { SealingOutboundCallsRepository } from "../app/sealed-outbound-calls.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ApplicationPiiKey } from "./application-pii.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * The instance's infrastructure with its checkpointer sealing what a checkpoint holds (#1401) and its outbound calls'
 * store sealing their requests and results (#1763), when the application names its `@DatabaseStorage({ piiSecret })`: the same key on every instance, so any of them
 * opens what another sealed. Without one — an instance's own key, or a test's fixed fallback — nothing is
 * sealed: such a key is shared with no other instance and outlives no process.
 */
export function sealedInfrastructureOf(
  infrastructure: Infrastructure,
  piiKey: ApplicationPiiKey,
  assembled: AssembledApplication,
): Infrastructure {
  const meta = assembled.storage?.database?.meta;
  const { compression, additionalDecoders, unknownCodecWait } = meta ?? {};
  const codec = new PayloadCodec(compression, additionalDecoders, unknownCodecWait);
  if (piiKey.isInstanceKey || meta?.piiSecret === undefined)
    // no seal: a value is compressed by a wrapper of its own (#1661), which reads every built-in codec even when
    // nothing is compressed any more, so compression turned off strands no checkpoint an earlier configuration compressed
    return {
      ...infrastructure,
      checkpointer: new CompressingCheckpointSaver(infrastructure.checkpointer, codec),
      // no key opens a call an earlier configuration sealed: refused, never handed on as the call's own text
      outboundCalls: new SealingOutboundCallsRepository(infrastructure.outboundCalls, undefined),
      payloadCodec: codec,
    };
  const keys = { key: piiKey.key, previousKey: piiKey.previousKey };
  return {
    ...infrastructure,
    checkpointer: new SealingCheckpointSaver(infrastructure.checkpointer, keys, codec),
    outboundCalls: new SealingOutboundCallsRepository(infrastructure.outboundCalls, keys),
    // an operator's directive on the fence row is sealed with the same keys (#1529)
    steerSeal: keys,
    // the root queue's payloads are compressed before they are sealed, and read with every decoder (#1689)
    payloadCodec: codec,
  };
}
