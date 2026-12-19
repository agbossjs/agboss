import type { MediaSentRecord } from "../flow/runtime/step-records.js";
import { observingSends } from "./decisions-failover.js";

/**
 * One decision call that records, at each send, the media types it carries (#1703 audit): once per
 * provider and model the request is sent to (the primary, and every fallback asked, even one that
 * failed), so a failure after the send leaves the record. A call that goes through no provider chain is
 * recorded under its own model. Retries inside one provider are one send: one record covers them.
 */
export async function sentAndRecorded<TResult>(
  mediaTypes: readonly string[],
  model: string,
  caller: string,
  record: MediaSentRecord[],
  call: () => Promise<TResult>,
): Promise<TResult> {
  if (mediaTypes.length === 0) return call();
  const own = mediaTypes.map((mediaType): MediaSentRecord => ({ mediaType, model, caller }));
  record.push(...own);
  let isHopped = false;
  return observingSends((hop) => {
    if (!isHopped) {
      for (const first of own) record.splice(record.indexOf(first), 1);
    }
    isHopped = true;
    record.push(...mediaTypes.map((mediaType) => ({ mediaType, ...hop, caller })));
  }, call);
}
