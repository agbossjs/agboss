import type { Expiry } from "./expiry.js";
import type { RetentionSources } from "./retention-sweep.js";

/** How many unflagged ended execution records one look compacts (#865 AC1, decision 114). */
export const PAYLOAD_COMPACTION_PER_LOOK = 500;

/** The unflagged ended execution payloads (#865 AC1, decision 114): stripped in bounded batches per look. */
export const payloadCompactionExpiry = ({
  executionHistory,
  fullPayloadGraceWindow,
}: RetentionSources): Expiry => ({
  what: "the unflagged execution payloads",
  batch: PAYLOAD_COMPACTION_PER_LOOK,
  remove:
    executionHistory &&
    ((cutoff) => executionHistory.compactPayloadsBefore(cutoff, PAYLOAD_COMPACTION_PER_LOOK)),
  retention: fullPayloadGraceWindow,
});

/** The kept executions past the application's retention, or past their workflow's shorter one (#1318). */
export const historyExpiry = ({
  executionHistory,
  executionRecordRetention,
  historyTtls,
}: RetentionSources): Expiry => ({
  what: "the kept execution records",
  remove:
    executionHistory &&
    ((cutoff) => {
      if (executionRecordRetention === undefined || !historyTtls?.size)
        return executionHistory.deleteExpired(cutoff);
      // the look's one "now", read back from its cutoff
      const now = cutoff.getTime() + executionRecordRetention;
      return executionHistory.deleteExpired(
        cutoff,
        new Map([...historyTtls].map(([workflow, ttl]) => [workflow, new Date(now - ttl)])),
      );
    }),
  retention: executionRecordRetention,
});
