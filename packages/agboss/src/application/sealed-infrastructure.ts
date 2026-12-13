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
  return piiKey.isInstanceKey || assembled.storage?.database?.meta.piiSecret === undefined
    ? infrastructure
    : {
        ...infrastructure,
        checkpointer: new SealingCheckpointSaver(infrastructure.checkpointer, {
          key: piiKey.key,
          previousKey: piiKey.previousKey,
        }),
        // an operator's directive on the fence row is sealed with the same keys (#1529)
        steerSeal: { key: piiKey.key, previousKey: piiKey.previousKey },
      };
}
