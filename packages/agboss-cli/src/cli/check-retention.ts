import { judgeGateTtlOf, type AssembledApplication } from "@agboss/core/internal";
import type { GatesPolicy } from "./gates-policy.js";

/**
 * Layer-3 project-gate warning `[retention.compaction-shorter-than-schedule]` (#865 AC1, decisions 35, 114, 147):
 * warns when `retention.fullPayloadGraceWindow` compacts unflagged execution payloads sooner than
 * `gates.schedule.eval.every` runs.
 */
export function compactionScheduleWarningOf(
  assembled: Pick<AssembledApplication, "fullPayloadGraceWindow">,
  policy: GatesPolicy | undefined,
): string | undefined {
  const graceMs = assembled.fullPayloadGraceWindow;
  const every = policy?.gates?.schedule?.eval?.every;
  const msMatch = /^(\d+)ms$/u.exec(String(every));
  const everyMs = msMatch === null ? judgeGateTtlOf(every) : Number(msMatch[1]);
  if (graceMs === undefined || everyMs === undefined || graceMs >= everyMs) return undefined;
  return `[retention.compaction-shorter-than-schedule] retention.fullPayloadGraceWindow (${String(graceMs)} ms) is shorter than gates.schedule.eval.every (${String(every)}): unflagged execution payloads will be compacted before the scheduled eval can score or mine them`;
}
