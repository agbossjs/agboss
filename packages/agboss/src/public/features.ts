/** Decision feature sets (#1703): catalogs of typed questions with a version each. */
export {
  diffFeatures,
  type FeatureChanges,
  type FeatureHashes,
} from "../llm/features/feature-hash.js";
export {
  defineFeatures,
  FeatureSet,
  joinFeatures,
  type FeaturePick,
  type FeaturePlacement,
  type FeatureQuestions,
  type FeatureSetOptions,
  type JoinedFeatures,
} from "../llm/features/feature-set.js";
export type {
  AnswersOfRequest,
  AnswersOfSet,
  AskedDecision,
  FeatureRequest,
} from "../llm/features/feature-request.js";
