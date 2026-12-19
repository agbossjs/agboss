import type { DecisionAnswer } from "../llm/decisions.js";

/** One feature's answer with the version of the feature it answered (#1703). */
export interface FeatureAnswerRecord {
  readonly hash: string;
  readonly answer: DecisionAnswer;
}

/** What a record of a decision over a feature set adds: each feature's version and answer, by id (#1703). */
export interface FeaturesAnswered {
  readonly features?: Readonly<Record<string, FeatureAnswerRecord>>;
}
