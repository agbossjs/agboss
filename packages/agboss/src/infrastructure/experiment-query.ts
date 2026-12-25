import type { ExperimentQuery, ExperimentRecord, StickyPinKey } from "../experiments/record.js";

/** The key of a pin in a store that keeps them in a map: its four parts, as JSON, so no separator is ambiguous. */
export const pinKeyOf = (key: StickyPinKey): string =>
  JSON.stringify([key.tenantId, key.experimentId, key.kind, key.subjectKey]);

/** Whether `record` is one `query` selects. */
export const matchesQuery = (record: ExperimentRecord, query: ExperimentQuery): boolean =>
  (query.workflow === undefined || record.workflow === query.workflow) &&
  (query.statuses === undefined || query.statuses.includes(record.status)) &&
  (query.after === undefined || recordsOrder(query.after, record) < 0) &&
  (query.tenantId === undefined ||
    record.tenantScope === query.tenantId ||
    record.tenantScope === "*");

/** The order `list` answers in: oldest first, ties by id. */
export const recordsOrder = (
  a: Pick<ExperimentRecord, "createdAt" | "experimentId">,
  b: Pick<ExperimentRecord, "createdAt" | "experimentId">,
): number =>
  a.createdAt.getTime() - b.createdAt.getTime() ||
  (a.experimentId < b.experimentId ? -1 : a.experimentId > b.experimentId ? 1 : 0);
