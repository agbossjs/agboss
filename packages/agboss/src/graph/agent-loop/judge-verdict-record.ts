import { JudgeVerdict } from "../../components/judge-decorators.js";
import { carryRecords } from "../../flow/runtime/carried-records.js";
import { bareRecordOf, ComponentKind } from "../../flow/runtime/records.js";
import type { JudgeVerdictRecord, MediaSentRecord } from "../../flow/runtime/step-records.js";

/** A verdict as the step's record keeps it (#395 C3). */
export const verdictRecordOf = (
  judge: string,
  attempt: number,
  verdict: JudgeVerdict,
  media: readonly MediaSentRecord[] = [],
): JudgeVerdictRecord => ({
  judge: bareRecordOf(judge, ComponentKind.Judge),
  attempt,
  passed: verdict.passed,
  ...(verdict.passed ? {} : { reason: verdict.reason }),
  ...(verdict.metrics === undefined ? {} : { metrics: verdict.metrics }),
  ...(media.length === 0 ? {} : { media: [...media] }),
});

/**
 * A judge's call that fails after its media was sent keeps the record (#1703): the failure carries a failed
 * verdict record for the attempt, with the media (the call has no verdict of its own).
 */
export function carryMediaOnFailure(
  failure: unknown,
  judge: string,
  attempt: number,
  verdicts: readonly JudgeVerdictRecord[],
  media: readonly MediaSentRecord[],
): unknown {
  if (media.length === 0) return failure;
  const failed = JudgeVerdict.failed("the judge's call failed after its media was sent");
  carryRecords(failure, {
    judgeVerdicts: [
      ...verdicts,
      { ...verdictRecordOf(judge, attempt, failed, media), isCallFailure: true },
    ],
  });
  return failure;
}

/** The media a judge's calls send, as they are sent. */
export const newMediaList = (): MediaSentRecord[] => [];
