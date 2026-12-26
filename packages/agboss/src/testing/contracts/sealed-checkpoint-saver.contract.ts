import type { BaseCheckpointSaver } from "../../langchain-adapter/checkpoints.js";
import { SealingCheckpointSaver } from "../../app/sealed-checkpointer.js";
import { pingCheckpointSaver } from "../../health/readiness-checks.js";
import { checkpointSaverContract } from "./checkpoint-saver.contract.js";
import { registerContract } from "./define.js";
import type { ContractTarget } from "./instance-context.js";
import { SEAL_KEYS } from "./sealed-checkpoint-saver-data.js";
import { SEALED_CHECKPOINT_CASES } from "./sealed-checkpoint-saver.cases.js";

/** Wraps `target` in `SealingCheckpointSaver`; strips `capabilities` because the wrapper does not expose `latestByStep`. */
function sealedTargetOf(
  target: ContractTarget<BaseCheckpointSaver>,
): ContractTarget<BaseCheckpointSaver> {
  return {
    name: `${target.name}, sealed`,
    instance: async (context) =>
      new SealingCheckpointSaver(await target.instance(context), SEAL_KEYS),
    ...(target.reset === undefined ? {} : { reset: () => target.reset?.() }),
    ...(target.close === undefined
      ? {}
      : {
          close: (store) =>
            target.close?.(store instanceof SealingCheckpointSaver ? store.saver : store),
        }),
  };
}

/**
 * `sealedCheckpointSaverContract` (#1401): proves a `BaseCheckpointSaver` keeps sealed values
 * sealed — runs `checkpointSaverContract` under `SealingCheckpointSaver` (without optional
 * `latestByStep` capabilities) and checks against the raw saver that no canary leaks, envelopes
 * stay intact across `getTuple` / `list` / `putWrites`, rotation and re-seal work, and plain /
 * malformed / relocated values fail closed.
 */
export function sealedCheckpointSaverContract(target: ContractTarget<BaseCheckpointSaver>): void {
  checkpointSaverContract(sealedTargetOf(target));
  registerContract(
    "sealed checkpoint saver contract",
    target,
    [{ cases: SEALED_CHECKPOINT_CASES }],
    pingCheckpointSaver,
  );
}
