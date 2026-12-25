import type { ExperimentRecord } from "../experiments/record.js";
import type { ExperimentRepository } from "../infrastructure/experiment.repository.js";
import { isServing } from "../experiments/experiment-changes.js";

/** The experiments one page reads. */
const PAGE = 200;

/** The profiles roots may be sent to: those of the open variants and of the winners that serve until their experiment is closed. */
export async function openProfilesOf(
  repository: Pick<ExperimentRepository, "list">,
): Promise<ReadonlySet<string>> {
  const profiles = new Set<string>();
  let after: ExperimentRecord | undefined;
  do {
    const page: readonly ExperimentRecord[] = await repository.list({
      statuses: ["active", "promoted"],
      limit: PAGE,
      after,
    });
    for (const record of page)
      for (const variant of record.variants)
        if (variant.profile !== undefined && isServing(record, variant))
          profiles.add(variant.profile);
    after = page.length < PAGE ? undefined : page.at(-1);
  } while (after !== undefined);
  return profiles;
}
