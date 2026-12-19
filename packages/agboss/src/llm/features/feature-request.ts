import { DecisionError } from "../../core/error-families/decision-errors.js";
import type { DecisionOutcome } from "../decision-response.js";
import type {
  AnswerOf,
  AnswersOf,
  DecisionQuestions,
  DecisionRequest,
  DecisionState,
} from "../decisions.js";
import { FeatureSet } from "./feature-set.js";

/** A decision about a state over a catalog of features (#1703): the answers are typed from the set. */
export interface FeatureRequest<S extends FeatureSet = FeatureSet> {
  readonly state: DecisionState;
  readonly features: S;
  readonly questions?: undefined;
}

/** The answers a feature set gives: each feature's, by id (a pick by groups or tags: the ones asked). */
export type AnswersOfSet<S> =
  S extends FeatureSet<infer F> ? { readonly [K in keyof F]: AnswerOf<NonNullable<F[K]>> } : never;

/** The answers a request gets: its questions' (typed by them), or its feature set's. */
export type AnswersOfRequest<R> = R extends { readonly features: infer S extends FeatureSet }
  ? AnswersOfSet<S>
  : R extends { readonly questions: infer Q extends DecisionQuestions }
    ? AnswersOf<Q>
    : never;

/** What `decide` takes: ad hoc `questions`, or `features` of a set — never both, never neither. */
export type AskedDecision = DecisionRequest | FeatureRequest;

/** What a request may hold, whichever of the two forms its type says. */
interface AskedParts {
  readonly state: DecisionState;
  readonly questions?: DecisionQuestions | undefined;
  readonly features?: FeatureSet | undefined;
}

/** The request as the Decisions API gets it: a feature request's questions are its set's, with their versions kept aside. */
export function questionsOf(request: AskedDecision): DecisionRequest {
  // a typed request holds one of the two; an untyped caller may pass both or neither
  const { state, questions, features }: AskedParts = request;
  const xor = (): DecisionError.InvalidRequest =>
    new DecisionError.InvalidRequest({
      message:
        "[feature-set.questions-xor-features] a decision takes exactly one of questions or features",
    });
  if (features === undefined) {
    if (questions === undefined) throw xor();
    return { state, questions };
  }
  if (questions !== undefined) throw xor();
  if (!(features instanceof FeatureSet)) {
    throw new DecisionError.InvalidRequest({
      message: "[feature-set.not-a-set] features is a FeatureSet: defineFeatures({ features })",
    });
  }
  return { state, questions: features.questions, featureHashes: features.hashes };
}

/** What the model read of a request, with the versions of the features it asks put back (the masking never saw them). */
export const featuresKept = (read: DecisionRequest, resolved: DecisionRequest): DecisionRequest =>
  resolved.featureHashes === undefined ? read : { ...read, featureHashes: resolved.featureHashes };

/** The outcome with each answered feature's version beside its answer, in the call's usage record (what the execution record keeps). */
export function withFeatureAnswers(
  outcome: DecisionOutcome,
  request: DecisionRequest,
): DecisionOutcome {
  const hashes = request.featureHashes;
  if (hashes === undefined) return outcome;
  const features = Object.fromEntries(
    Object.entries(outcome.answers).map(([id, answer]) => [id, { hash: hashes[id] ?? "", answer }]),
  );
  return { ...outcome, usage: { ...outcome.usage, features } };
}
