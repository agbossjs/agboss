import type { PauseRecord } from "../infrastructure/pause-record.js";
import { pauseKeyOf } from "../infrastructure/pause-key.js";
import type { AgbossSpanLink, TraceOrigin } from "./trace-origin.js";
import { parseTraceparent } from "./w3c-trace-context.js";

/**
 * The link from a resumed pass to the step that paused (#1611): `pause-resume`, with the pause's key and
 * how long it waited on the application's `Clock`. A pause with no (valid) `traceparent` — opened before
 * #1611, or outside a traced step — has none.
 */
export function pauseResumeLinkOf(pause: PauseRecord, now: Date): AgbossSpanLink | undefined {
  const parsed = parseTraceparent(pause.traceparent);
  if (parsed === undefined) return undefined;
  return {
    traceparent: parsed.traceparent,
    kind: "pause-resume",
    attributes: {
      "agboss.pause.key": pauseKeyOf(pause.tenantId, pause.pauseId),
      "agboss.pause.wait_ms": Math.max(0, now.getTime() - pause.askedAt.getTime()),
    },
  };
}

/**
 * Where the trace of a pass that takes `pauses`' answers begins: the caller's trace context (an HTTP
 * webhook's) as its remote parent when it gave one, else a trace of its own — never the pausing step's
 * trace as the parent, which may be days old — and a `pause-resume` link to each pause's step.
 */
export function resumeOriginOf(
  pauses: readonly PauseRecord[],
  now: Date,
  given: TraceOrigin | undefined,
): TraceOrigin | undefined {
  const resumes = pauses.flatMap((pause) => pauseResumeLinkOf(pause, now) ?? []);
  // a follow-up of an A2A task: the pausing step is the previous turn's last span too
  const links =
    given?.isNextTurn === true
      ? [...resumes, ...resumes.map((link) => ({ ...link, kind: "a2a-previous-turn" as const }))]
      : resumes;
  if (links.length === 0) return given;
  return { ...given, links: [...(given?.links ?? []), ...links] };
}
