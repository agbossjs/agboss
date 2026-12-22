import { PayloadCodec } from "../storage/payload-codec.js";
import { CompressingCheckpointSaver } from "../app/compressing-checkpointer.js";
import { SealingCheckpointSaver } from "../app/sealed-checkpointer.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { ApplicationPiiKey } from "./application-pii.js";
import type { AssembledApplication } from "./assemble.js";

/**
 * The instance's infrastructure with its checkpointer sealing what a checkpoint holds (#1401), when the
 * application names its `@DatabaseStorage({ piiSecret })`: the same key on every instance, so any of them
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
  const isCompressing = compression !== undefined || additionalDecoders !== undefined;
  const codec = new PayloadCodec(compression, additionalDecoders, unknownCodecWait);
  if (piiKey.isInstanceKey || meta?.piiSecret === undefined)
    // no seal: a value is compressed (or only read) by a wrapper of its own (#1661)
    return isCompressing
      ? {
          ...infrastructure,
          checkpointer: new CompressingCheckpointSaver(infrastructure.checkpointer, codec),
          payloadCodec: codec,
        }
      : // compression turned off never strands a queued row an earlier configuration compressed (#1689)
        { ...infrastructure, payloadCodec: codec };
  return {
    ...infrastructure,
    checkpointer: new SealingCheckpointSaver(
      infrastructure.checkpointer,
      { key: piiKey.key, previousKey: piiKey.previousKey },
      codec,
    ),
    // an operator's directive on the fence row is sealed with the same keys (#1529)
    steerSeal: { key: piiKey.key, previousKey: piiKey.previousKey },
    // the root queue's payloads are compressed before they are sealed, and read with every decoder (#1689)
    payloadCodec: codec,
  };
}
