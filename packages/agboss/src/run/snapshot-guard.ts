import type { AIMessageChunk } from "../langchain-adapter/messages.js";
import { ModelSnapshotMismatchError } from "../flow/runtime/hold-errors.js";
import { BuildStatus, type StartedBuild } from "../manifest/build-status.js";

/**
 * The wire guard of a model's snapshot (#1461, decisions 63 and 67): where a provider reports the model it
 * served (`response_metadata.model_name`, `model`, `modelVersion`) and the attested manifest sealed an
 * explicit `modelSnapshot` for the slot, a reply from any other is not handed on. Offline by construction:
 * it reads the answer, never probes. An unattested or overridden build seals nothing, so nothing is held.
 * A slot pinned only by the dated name in `model` is not compared: providers report such names in forms of
 * their own (a vendor prefix), and holding a payment tree on a spelling would be the worse failure.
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

/** The guard of one agent slot (`<workflow>/agent:<name>`): its error for a reply it must not hand on. */
export function snapshotGuardOf(
  build: StartedBuild | undefined,
  slot: string,
): ((response: AIMessageChunk) => ModelSnapshotMismatchError | undefined) | undefined {
  if (build?.status !== BuildStatus.Attested) return undefined;
  const sealed = build.models?.[slot]?.modelSnapshot;
  if (sealed === undefined) return undefined;
  return (response) => {
    const served = servedModelOf(response.response_metadata);
    return served === undefined || served === sealed
      ? undefined
      : new ModelSnapshotMismatchError({ slot, sealed, served });
  };
}
