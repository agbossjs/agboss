import type {
  ExecutionStreamView,
  ExecutionTimelineEvent,
  SequencedExecutionEvent,
} from "../infrastructure/execution-stream.repository.js";

/**
 * What a reader of the execution stream sees of an event (#1613): the `"operator"` view is the whole timeline, the
 * `"client"` view (a browser's, the default of the SSE helpers) the chat-safe events only — no step, tool result, retrieval,
 * lease takeover, hand-over or steer, none of the instance ids, hashes and pause ids they carry — and of a pause only
 * that it waits and how many answers it waits for, never why the framework holds it.
 */
function isClientKind(kind: ExecutionTimelineEvent["kind"]): boolean {
  switch (kind) {
    case "cursor-expired":
    case "execution-started":
    case "text-delta":
    case "discarded":
    case "tool-call":
    case "execution-paused":
    case "execution-resumed":
    case "execution-ended":
      return true;
    default:
      return false;
  }
}

/** The event as a client sees it, or `undefined` when a client does not see it. */
export function clientEventOf(event: SequencedExecutionEvent): SequencedExecutionEvent | undefined {
  const { event: timeline } = event;
  if (!isClientKind(timeline.kind)) return undefined;
  if (timeline.kind !== "execution-paused") return event;
  const shown = {
    kind: timeline.kind,
    ...(timeline.isHeld === undefined ? {} : { isHeld: timeline.isHeld }),
    pendingCount: timeline.pendingCount,
  } satisfies ExecutionTimelineEvent;
  return { ...event, event: shown };
}

/** The event as the view shows it; `undefined` when the view does not. */
export function viewedEventOf(
  event: SequencedExecutionEvent,
  view: ExecutionStreamView,
): SequencedExecutionEvent | undefined {
  return view === "operator" ? event : clientEventOf(event);
}
