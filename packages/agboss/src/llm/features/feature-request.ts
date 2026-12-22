import { definedOf } from "../../infrastructure/clock.js";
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
  const { name, hash, origin, hashes } = features;
  return { state, questions: features.questions, featureSet: { name, hash, origin, hashes } };
}

/** What the model read of a request, with the versions of the features it asks put back (the masking never saw them). */
export const featuresKept = (read: DecisionRequest, resolved: DecisionRequest): DecisionRequest =>
  resolved.featureSet === undefined ? read : { ...read, featureSet: resolved.featureSet };

/** The outcome with the call's `decision` (what the step's record keeps, #1703): each answered feature's version beside its answer. */
export function withFeatureAnswers(
  outcome: DecisionOutcome,
  request: DecisionRequest,
): DecisionOutcome {
  const { featureSet } = request;
  if (featureSet === undefined) return outcome;
  // the questions were the set's, and a validated outcome answers each of them: every answered id has its version
  const answers = Object.fromEntries(
    Object.entries(outcome.answers).map(([id, answer]) => [
      id,
      { hash: definedOf(featureSet.hashes[id], "an answered feature has its version"), answer },
    ]),
  );
  const decision = {
    set: featureSet.name ?? `set:${featureSet.hash.slice(0, 12)}`,
    setHash: featureSet.hash,
    model: outcome.usage.model,
    answers,
  };
  return { ...outcome, usage: { ...outcome.usage, decision } };
}
