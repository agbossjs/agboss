import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import { isOpen } from "../experiments/experiment-changes.js";

/** The most active experiments one look reads. */
const LISTED = 500;

/** The profiles the open variants of the active experiments run on; `undefined` when there are more experiments than one look reads. */
export async function openProfilesOf(
  repository: Pick<ExperimentRepository, "list">,
): Promise<ReadonlySet<string> | undefined> {
  const active = await repository.list({ status: "active", limit: LISTED });
  if (active.length >= LISTED) return undefined;
  return new Set(
    active.flatMap((record) =>
      record.variants
        .filter(isOpen)
        .flatMap((variant) => (variant.profile === undefined ? [] : [variant.profile])),
    ),
  );
}
