import { StepError } from "../core/error-families/step-errors.js";
import { GuardrailSide } from "../components/policy-decorators.js";
import {
  createYesNoDecider,
  type DecisionVoice,
  type LaunchDecider,
} from "../flow/runtime/launch/launch-decider.js";
import {
  GUARDRAIL_ANSWER_DESCRIPTION,
  GUARDRAIL_ANSWER_TOOL,
  GUARDRAIL_INSTRUCTIONS,
  GUARDRAIL_QUESTION,
  GUARDRAIL_SYSTEM,
  guardrailInputHeading,
  guardrailOutputHeading,
} from "../prompts/guardrail.js";
import { carryRecords } from "../flow/runtime/carried-records.js";
import { guardrailDecisionOf, type MediaSentRecord } from "../flow/runtime/step-records.js";
import { isRedactedPiece } from "../files/file-pieces.js";
import { sentAndRecorded } from "../llm/media-audit.js";
import { isExemptImageType } from "../pii/decision-media-guard.js";
import type { LoadedModelGuardrail } from "./assembly.js";
import { piecesOfGuarded, type GuardedText } from "./guarded-text.js";
import type { GuardrailDecision, GuardrailRuntimeParts } from "./runtime.js";

/** A model guardrail at run time (#120): one yes / no decision on its model. */

const headingOf = (checked: GuardedText): string =>
  checked.side === GuardrailSide.Input
    ? guardrailInputHeading(checked.component.name)
    : guardrailOutputHeading(checked.component.name);

/** The cost caller of a guardrail, also its script key in tests (`guardrailKeyOf`). */
const guardrailCaller = (name: string): string => `guardrail:${name}`;

const voiceOf = (name: string): DecisionVoice => ({
  caller: guardrailCaller(name),
  user: { kind: "guardrail", guardrail: name },
  system: GUARDRAIL_SYSTEM,
  tool: { name: GUARDRAIL_ANSWER_TOOL, description: GUARDRAIL_ANSWER_DESCRIPTION },
});

/**
 * The media types a model guardrail is sent unmasked under PII policies (#1703): the parts of files read
 * under policies, but not a redacted copy's and not the png, jpeg and webp images PII exempts.
 */
function unmaskedMediaTypesOf(checked: GuardedText): string[] {
  return (checked.files ?? [])
    .filter((file) => file.isMasked === true)
    .flatMap((file) => file.pieces)
    .flatMap((piece) =>
      piece.kind === "text" ||
      isRedactedPiece(piece) ||
      (piece.kind === "image" && isExemptImageType(piece.mediaType))
        ? []
        : [piece.mediaType],
    );
}

/** A model guardrail's decision: one yes / no on its model; a failed call fails closed. */
export function modelDecisionOf(
  guardrail: LoadedModelGuardrail,
  parts: GuardrailRuntimeParts,
): GuardrailDecision {
  const { name, prompt, threshold } = guardrail;
  const model = parts.modelOf(guardrail.model, guardrail.modelProvider, guardrail.unpriced);
  const decider: LaunchDecider = createYesNoDecider(voiceOf(name), model, parts.deciderDeps);
  return async (checked, spent) => {
    const media: MediaSentRecord[] = [];
    const outcome = await sentAndRecorded(
      unmaskedMediaTypesOf(checked),
      guardrail.model,
      guardrailCaller(name),
      media,
      () =>
        decider.decide({
          input: `${headingOf(checked)}\n${checked.text}`,
          pieces: piecesOfGuarded(checked),
          instructions: GUARDRAIL_INSTRUCTIONS,
          questions: [{ target: GUARDRAIL_QUESTION, prompt }],
        }),
    );
    if (outcome.usage !== undefined) spent.push(outcome.usage);
    if (outcome.kind === "failed") {
      const failure = new StepError.Guardrail({
        guardrail: name,
        usage: [...spent],
        reason: outcome.reason,
        // the call's own error: `.onError(ModelCallError, …)` finds it through the cause chain
        ...(outcome.cause === undefined ? {} : { cause: outcome.cause }),
      });
      // media already sent stays on the record when the call fails after the send (#1703): it blocked, closed
      if (media.length > 0)
        carryRecords(failure, {
          guardrailDecisions: [
            guardrailDecisionOf(name, checked.side, { isBlocked: true, probability: 1, media }),
          ],
        });
      throw failure;
    }
    const probability = outcome.probabilities[GUARDRAIL_QUESTION] ?? 0;
    return { isBlocked: probability >= threshold, probability, media };
  };
}
