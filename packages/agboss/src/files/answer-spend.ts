import type { UsageRecord } from "../finops/usage.js";
import { takeCarriedRecords } from "../flow/runtime/carried-records.js";
import type { GuardrailDecisionRecord } from "../flow/runtime/step-records.js";
import { checkGuardrails, type GuardrailsChecked } from "../guardrails/runtime.js";
import { ToolAnswerWithheldReason } from "../infrastructure/execution-audit-log.repository.js";
import { AnswerUnreadError, onAnswer, readAnswer } from "../graph/agent-loop/withheld-answer.js";
import type { PiiTokenMap } from "../pii/tokens.js";
import { fileMaskOf, type FileMask } from "./file-mask.js";

/** What reading the files of a tool's answer costs, kept as soon as it is paid: an answer withheld later still counts it (#1763). */

/** The mask of a file a tool gave, against the tokens the execution has (`known`): a detection that fails is an `AnswerUnreadError` (#1763). */
export function answerMaskOf(
  set: Parameters<typeof fileMaskOf>[0],
  known: PiiTokenMap,
): FileMask | undefined {
  const mask = fileMaskOf(set, known);
  if (mask === undefined) return undefined;
  return {
    ...mask,
    mask: (text, tokens) => readAnswer(() => mask.mask(text, tokens)),
  };
}

/**
 * The guardrails on a tool's answer. When they cannot decide, what they cost until then is in `spent`, whatever the error
 * carries, and the `AnswerUnreadError` (#1763) carries none of it: each record is billed once.
 */
export async function checkedAnswer(
  guardrails: Parameters<typeof checkGuardrails>[0],
  checked: Parameters<typeof checkGuardrails>[1],
  observer: Parameters<typeof checkGuardrails>[2],
  spent: UsageRecord[],
): Promise<GuardrailsChecked> {
  const paid: UsageRecord[] = [];
  try {
    return await onAnswer(ToolAnswerWithheldReason.Guardrail, () =>
      checkGuardrails(guardrails, checked, observer, paid),
    );
  } catch (error) {
    spent.push(...paid);
    if (!(error instanceof AnswerUnreadError)) throw error;
    throw new AnswerUnreadError([], error.cause, error.reason);
  }
}

/** The record of files a guardrail's model was sent before its call failed (#1703): it stays with the withheld call; nothing when there is none. */
export function sentToGuardrail(cause: unknown): {
  readonly decisions?: readonly GuardrailDecisionRecord[];
} {
  const { guardrailDecisions: decisions } = takeCarriedRecords(cause);
  return decisions.length === 0 ? {} : { decisions };
}
