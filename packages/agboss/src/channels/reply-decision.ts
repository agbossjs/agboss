import { decisionSpendOf } from "../finops/failed-decision.js";
import { reportToFrame } from "../finops/report-to-frame.js";
import { originalErrorOf } from "../models/transport/failed-call.js";
import { Decision } from "../llm/decisions.js";
import type { ModelGateway } from "../llm/gateway.js";
import { maskedModelText } from "../pii/model-boundary.js";
import { REPLY_DECISION_QUESTION, replyInputMessage } from "../prompts/reply-interpreter.js";
import type { AssembledReplyInterpreter } from "./discovery.js";
import type { ModelReading, ReplyInterpreterInput, ReplyPii } from "./reply-reader.js";

/**
 * A reply read by a decision model (#267 S124 a): approve / refuse only — one
 * `Decision.boolean("approved")` about the pause's question and the reply (the input message, masked by
 * the PII policies like a chat interpreter's), the interpreter's `prompt` as its instructions. The
 * answer is `{ approved }`, approved when P(yes) > 0.5 — never a `reason` or `overrideInput`
 * (every role is an approval role, #647, so any role may name one).
 * The call is counted under the interpreter's cost caller, `channel-interpreter:<name>`.
 */

/** The question's id: the answer's only field. */
export const APPROVED_QUESTION = "approved";

/** P(yes) above which a reply approves. */
const APPROVAL_THRESHOLD = 0.5;

/** Where a decision interpreter's call goes: the gateway, its decision model, the policies. */
export interface ReplyDecisionSite {
  readonly gateway: ModelGateway;
  readonly model: string;
  /** The `name` of the `@ModelProvider` the cascade resolved it to (#1313). */
  readonly modelProvider?: string | undefined;
  readonly caller: string;
  readonly pii: ReplyPii;
}

/** One reading of `input` by a decision-model interpreter. */
export async function readByDecision(
  interpreter: AssembledReplyInterpreter,
  input: ReplyInterpreterInput,
  site: ReplyDecisionSite,
): Promise<ModelReading> {
  const { decide } = site.gateway;
  if (decide === undefined)
    throw new TypeError(`${site.caller}: the model gateway cannot decide on ${site.model}`);
  const state = await maskedModelText(
    site.pii.policies,
    replyInputMessage(input.ask, input.reply),
    site.pii.known,
  );
  const instructions = `${REPLY_DECISION_QUESTION}\n\n${interpreter.instructions}`.trim();
  const asked = {
    caller: site.caller,
    model: site.model,
    modelProvider: site.modelProvider,
    request: {
      state: state.text,
      questions: { [APPROVED_QUESTION]: Decision.boolean(instructions) },
    },
  };
  const outcome = await decide(asked).catch((error: unknown) => {
    // the masking was paid, and the decision too when its answer came and could not be used (review 0.1.4 H2)
    const billed = decisionSpendOf(error);
    reportToFrame(billed === undefined ? state.usage : [...state.usage, billed]);
    throw originalErrorOf(error);
  });
  const usage = [...state.usage, outcome.usage];
  const answer = outcome.answers[APPROVED_QUESTION];
  if (answer?.type !== "boolean")
    return { kind: "declined", reason: "the model gave no yes / no answer", usage };
  return { kind: "answered", answer: { approved: answer.probability > APPROVAL_THRESHOLD }, usage };
}
