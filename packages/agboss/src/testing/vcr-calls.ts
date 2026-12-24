import { withoutUndefined } from "../types/defined.js";
import { DecisionError } from "../core/error-families/decision-errors.js";
import type { DecisionOutcome } from "../llm/decision-response.js";
import type {
  DecideSpec,
  DecisionSpec,
  EmbedSpec,
  EmbeddingOutcome,
  ModelGateway,
} from "../llm/gateway.js";
import { TestSetupError } from "./errors.js";
import { requestHashOf, type Cassette } from "./vcr-cassette.js";
import {
  decideSummaryOf,
  decisionSummaryOf,
  embedSummaryOf,
  type RecordedRequestSummary,
} from "./vcr-summary.js";

/**
 * The calls the recording gateway makes beside a chat model's (#395, #1519, #1622): a router's
 * decision, a judge's `decide` and an embeddings batch — each matched by its request's hash and
 * kept with a summary of what it asked.
 */

/** What a decision request is matched by and shown as: its model, instructions, input and options. */
export function decisionRequestOf({ model, request }: DecisionSpec): {
  readonly hash: string;
  readonly summary: RecordedRequestSummary;
} {
  const modelName = model.kind === "jev" ? model.model : model.settings.model;
  const instructions = request.instructions ?? "";
  return {
    hash: requestHashOf({
      model: modelName,
      instructions,
      input: request.input,
      options: request.options,
    }),
    summary: decisionSummaryOf(modelName, instructions, request.input, request.options),
  };
}

/** A judge's decision: recorded from `real`, or replayed under `judge:<name>` and its request. */
export async function decideOf(
  cassette: Cassette,
  real: () => ModelGateway,
  spec: DecideSpec,
): Promise<DecisionOutcome> {
  const { model, request } = spec;
  const hash = requestHashOf({ model, state: request.state, questions: request.questions });
  const requestSummary = decideSummaryOf(model, request.state, request.questions);
  const features = request.featureSet?.hashes;
  if (!cassette.records(spec.caller, hash)) {
    cassette.assertFeaturesCurrent(spec.caller, hash, features);
    return cassette.decide(spec.caller, hash, requestSummary);
  }
  const decide = real().decide;
  if (decide === undefined)
    throw new DecisionError.InvalidRequest({
      message: `the recording gateway cannot decide (${model})`,
    });
  const outcome = await decide(spec);
  cassette.record({
    kind: "decide",
    key: spec.caller,
    request: hash,
    requestSummary,
    outcome,
    ...(features === undefined ? {} : { features }),
  });
  return outcome;
}

/**
 * An embeddings batch (#1519): recorded from `real` under its caller and request (the model, its provider,
 * the texts, the dimensions and the task), or replayed with its vectors and its recorded spend — no network.
 */
export async function embedOf(
  cassette: Cassette,
  real: () => ModelGateway,
  spec: EmbedSpec,
): Promise<EmbeddingOutcome> {
  const { caller, model, modelProvider, texts, dimensions, taskType } = spec;
  const hash = requestHashOf({ model, modelProvider, texts, dimensions, taskType });
  const requestSummary = embedSummaryOf(model, texts, dimensions, taskType);
  if (!cassette.records(caller, hash)) {
    const stored = cassette.embed(caller, hash, requestSummary);
    return {
      vectors: stored.vectors.map((vector) => Float32Array.from(vector)),
      usage: stored.usage,
      ...(stored.modelVersion === undefined ? {} : { modelVersion: stored.modelVersion }),
    };
  }
  const embed = real().embed;
  if (embed === undefined)
    throw new TestSetupError({ message: `the recording gateway cannot embed (${model})` });
  const outcome = await embed(spec);
  const vectors = outcome.vectors.map((vector) => [...vector]);
  cassette.record({
    kind: "embed",
    key: caller,
    request: hash,
    requestSummary,
    // the attempts made again are this recording's, no part of the answer a replay gives
    outcome: withoutUndefined({
      vectors,
      usage: outcome.usage,
      modelVersion: outcome.modelVersion,
    }),
  });
  return outcome;
}
