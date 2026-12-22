import type { DecisionAnswer } from "../llm/decisions.js";

/** One feature's answer with the version of the feature it answered (#1703). */
export interface FeatureAnswerRecord {
  readonly hash: string;
  readonly answer: DecisionAnswer;
}

/**
 * One `decide` call over a feature set, as the step's record keeps it (`ExecutionStepRecord.decisions`, #1703):
 * the set (its `name`, else a short hash), its version, the model that answered, and each feature's answer with the
 * version of the feature. One entry per call: a step that asks the same feature twice keeps both answers.
 */
export interface DecisionRecord {
  readonly set: string;
  readonly setHash: string;
  readonly model: string;
  readonly answers: Readonly<Record<string, FeatureAnswerRecord>>;
}

/**
 * What a decision's usage record carries on its way to the step record: the decision, never a cost. A cost report
 * leaves it out (`withoutDecision`), so its lines stay money only.
 */
export interface Decided {
  readonly decision?: DecisionRecord;
}

/** The record without its `decision`: what a cost line is made of. */
export function withoutDecision<T extends Decided>(record: T): T {
  if (record.decision === undefined) return record;
  const copy = { ...record };
  Reflect.deleteProperty(copy, "decision");
  return copy;
}
