import type { AIMessageChunk } from "../langchain-adapter/messages.js";
import { ModelSnapshotMismatchError } from "../flow/runtime/hold-errors.js";
import { fallbackMarkOf } from "../finops/fallback-mark.js";
import { BuildStatus, type StartedBuild } from "../manifest/build-status.js";

/**
 * The wire guard of a model's snapshot (#1461, decisions 63 and 67): where a provider reports the model it
 * served (`response_metadata.model_name`, `model`, `modelVersion`) and the attested manifest sealed an
 * explicit `modelSnapshot` for the slot, a reply from any other is not handed on. Offline by construction:
 * it reads the answer, never probes. An unattested or overridden build seals nothing, so nothing is held.
 * A slot pinned only by the dated name in `model` is not compared: providers report such names in forms of
 * their own (a vendor prefix), and holding a payment tree on a spelling would be the worse failure. A reply of a
 * fallback hop the manifest sealed is the declared failover, not a switch behind the provider's back: it passes,
 * unless the hop has a sealed snapshot of its own and served another. A hop the manifest does not name is held.
 */

/** The model a provider says it served, when the answer says. */
export function servedModelOf(metadata: unknown): string | undefined {
  if (typeof metadata !== "object" || metadata === null) return undefined;
  const record = metadata as Readonly<Record<string, unknown>>;
  for (const key of ["model_name", "model", "modelVersion"]) {
    const value = record[key];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The guard of one agent slot (`<workflow>/agent:<name>`): its error for a reply it must not hand on. A reply the
 * framework marked as a fallback's (`fallbackMarkOf`) is held to its own hop of the sealed chain.
 */
export function snapshotGuardOf(
  build: StartedBuild | undefined,
  slot: string,
): ((response: AIMessageChunk) => ModelSnapshotMismatchError | undefined) | undefined {
  if (build?.status !== BuildStatus.Attested) return undefined;
  const model = build.models?.[slot];
  if (model === undefined) return undefined;
  const own = model.modelSnapshot;
  if (own === undefined) return undefined;
  const heldTo = (sealed: string | undefined, served: string | undefined) =>
    sealed === undefined || served === undefined || served === sealed
      ? undefined
      : new ModelSnapshotMismatchError({ slot, sealed, served });
  return ({ response_metadata: metadata }) => {
    const served = servedModelOf(metadata);
    const mark = fallbackMarkOf(metadata);
    if (mark === undefined) return heldTo(own, served);
    const hop = model.fallbackChain.find(
      (one) => one.provider === mark.provider && one.model === mark.model,
    );
    return hop === undefined
      ? new ModelSnapshotMismatchError({ slot, sealed: own, served: served ?? mark.model })
      : heldTo(hop.modelSnapshot, served);
  };
}
