import { z } from "zod";
import { FailureAttribution } from "../intent/failure-attribution.js";

/** `attribution` (#1449): why a failed approved case failed; an annotation a reader never trusts as a verdict. */
export const AttributionSchema = z.looseObject({
  kind: z.enum(FailureAttribution).optional(),
  intentDriftSuspected: z
    .looseObject({
      intentChangeIds: z.array(z.string()),
      evidence: z.array(
        z.union([
          z.looseObject({
            mineRunId: z.string(),
            clusterId: z.string(),
            executionIds: z.array(z.string()),
            summary: z.string(),
          }),
          // #1558: a person's triage answers a draft was written from
          z.looseObject({
            kind: z.literal("eval-triage"),
            runId: z.string(),
            clusterId: z.string(),
            caseIds: z.array(z.string()),
            answers: z.looseObject({
              ruleChanged: z.literal("yes"),
              cohorts: z.array(z.string()),
              newBehaviourWanted: z.literal("yes"),
            }),
            summary: z.string(),
          }),
        ]),
      ),
    })
    .optional(),
});
