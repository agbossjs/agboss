import { ComponentKind } from "../flow/runtime/records.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import { isWithin, placesBefore, type Visit } from "./fork-places.js";
import type { ForkGraph } from "./fork-types.js";
import { targetText } from "./fork-visits.js";

/**
 * The approvals a fork would start after (#1621): what the source was allowed allows no other execution anything, whoever or
 * whatever decided it — a person, a timeout, an expiry, a poll —, so a live fork past one is refused, and forks from it instead,
 * where it is asked again. No live fork ever skipped an approval, so the steps a source that is a fork itself took over from its
 * own source hide none.
 */

/** The step of the record's own that asked: itself, or the one that launched the child it asked in; `undefined` when that child is not there. */
const askingVisitsOf = (record: ExecutionHistoryRecord): readonly (Visit | undefined)[] =>
  record.pauses.map(({ executionId, step }) =>
    executionId === record.executionId
      ? step
      : record.children.find((child) => isWithin(child, (one) => one.executionId === executionId))
          ?.launchedBy,
  );

/**
 * The steps to fork from, or before, instead of `index`: each main-path visit before it that asked for an approval or an external
 * task — itself, in a branch it launched or in a child — as `<nodeId>:<visit>`, in the order they ran. A child workflow whose
 * execution the record does not have may have asked.
 */
export function approvalsBefore(
  record: ExecutionHistoryRecord,
  graph: ForkGraph,
  index: number,
): readonly string[] {
  const launched = new Set(record.children.map(({ launchedBy }) => targetText(launchedBy)));
  return placesBefore(record, graph, index, {
    visits: askingVisitsOf(record),
    isOne: ({ step }) => {
      const kind = graph.nodes.get(step.nodeId)?.declaration.kind;
      return (
        kind === ComponentKind.ExternalTask ||
        (kind === ComponentKind.Workflow && !launched.has(targetText(step)))
      );
    },
  });
}
