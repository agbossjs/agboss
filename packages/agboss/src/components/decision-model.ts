import { assertOutsideRunOnce } from "../app/idempotency-scope.js";
import { assertMaskable } from "../pii/decision-media-guard.js";
import { modelReadingNow, type ModelReadingMask } from "../pii/model-boundary.js";
import { currentFrame } from "../flow/context/frame.js";
import { decisionSpendOf } from "../finops/failed-decision.js";
import type { UsageRecord } from "../finops/usage.js";
import { lazyLoad } from "../infrastructure/clock.js";
import type { DecisionQuestions, DecisionRequest } from "../llm/decisions.js";
import {
  featuresKept,
  questionsOf,
  withFeatureAnswers,
  type AnswersOfRequest,
  type AskedDecision,
} from "../llm/features/feature-request.js";
import type { DecisionOutcome } from "../llm/decision-response.js";
import type { Class } from "./injection.js";
import { takeModelCall } from "./model-call-bound.js";
import { SpendOutsideStepError } from "./spend-recorder.js";

/**
 * The injectable `DecisionModel` (#1313): `deps: [DecisionModel]` in a `@Tool`, an `@Action` or a
 * service of theirs, then `await this.decisions.decide({ state, questions })` — answers to closed
 * questions (a batch of `Decision` scoring) from a decisions model, with the cost of the call in the
 * step's (the tool call's) spend: the execution's cost report, its budgets and the ledger, as the
 * spend of any other model call. It replaces the 0.1.0 `ROUTER_FACTORY` for a project's own decisions.
 */

/** Which model answers: both optional — the cascade (`modelProvider` of the workflow and the application) gives the rest. */
export interface DecisionModelOptions {
  /** A model name or a role of the provider (`"fast"`); default the provider's own default. */
  readonly model?: string;
  /** The `@ModelProvider` class that serves it; default the workflow's, else the application's. */
  readonly modelProvider?: Class;
}

/**
 * Asks a decisions model closed questions (`deps: [DecisionModel]`). The call is checked against the
 * execution's budgets first (an exhausted budget stops it before any request) and stops with the
 * execution's cancel; what it spent is recorded in the step's usage even when the answer cannot be
 * used (a billed but invalid answer is still spent). Asked inside a tool of an agent with PII
 * policies, the request is read as that agent's model reads it (#1707): every text masked, a
 * detector that fails refuses the call with a `PiiError` — never sent unmasked.
 */
export abstract class DecisionModel {
  abstract decide<const R extends AskedDecision>(
    request: R,
    options?: DecisionModelOptions,
  ): Promise<AnswersOfRequest<R>>;
}

/** One call as the application's decision service takes it: who asks and what, under which cost caller. */
export interface DecisionCall {
  readonly caller: string;
  readonly options: DecisionModelOptions;
  readonly request: DecisionRequest;
}

/** What answers a call: the model resolved through the cascade, the gateway, the cost in the outcome. */
export type DecisionService = (call: DecisionCall) => Promise<DecisionOutcome>;

/** The cost caller of a service's decisions: `decision:<consumer>`. */
const decisionCaller = (consumer: string): string => `decision:${consumer}`;

/** The injected `DecisionModel`: one per consumer, spending into the frame of the current step. */
export class LiveDecisionModel extends DecisionModel {
  constructor(
    private readonly consumer: string,
    private readonly service: DecisionService | undefined,
  ) {
    super();
    Object.freeze(this);
  }

  async decide<const R extends AskedDecision>(
    request: R,
    options: DecisionModelOptions = {},
  ): Promise<AnswersOfRequest<R>> {
    const asked = questionsOf(request); // a feature set's questions (#1703), or the ad hoc ones
    // a store may run a `runOnce`'s `execute` again: a decision paid in it would be paid twice
    assertOutsideRunOnce(`DecisionModel.decide of ${this.consumer}`);
    const frame = currentFrame();
    const live =
      frame?.isClosed() === false
        ? { report: frame.services.reportUsage, signal: frame.execution.signal }
        : undefined;
    if (live?.report === undefined) {
      throw new SpendOutsideStepError({
        message: `[spend.outside-step] ${this.consumer} asked a decision outside a step or a tool call — ask it while the step (or the tool call) runs, so its cost has an execution to be billed to`,
      });
    }
    if (this.service === undefined) {
      throw new TypeError(`${this.consumer}: this application has no model gateway for decisions`);
    }
    // under the agent's PII policies bytes that cannot be masked do not leave (#1703)
    // what is checked is what is sent: the serialised form, where a `toJSON` has already spoken
    const reading = modelReadingNow();
    const checked = reading === undefined ? asked : checkedForSending(asked);
    // a tool's `maxModelCalls` (#1462): the call past it is refused before any request
    takeModelCall();
    const { report, signal } = live;
    // the masking reads the request as plain data: the versions of its features are put back (#1703)
    const sent = featuresKept(await readForSending(checked, reading, { report, signal }), asked);
    const outcome = await this.service({
      caller: decisionCaller(this.consumer),
      options,
      request: sent,
    }).catch((error: unknown) => {
      const billed = decisionSpendOf(error);
      if (billed !== undefined) report(billed); // an answer it billed and could not use (#1399)
      throw error;
    });
    const decided = withFeatureAnswers(outcome, asked);
    report(decided.usage);
    // validated against these very questions by the gateway: each id answered with its own type
    return decided.answers as AnswersOfRequest<R>;
  }
}

/** The request as it would be serialised, checked for media PII cannot mask; that very copy is what is sent. */
function checkedForSending<const Q extends DecisionQuestions>(
  request: DecisionRequest<Q>,
): DecisionRequest<Q> {
  const plain = JSON.parse(JSON.stringify(request)) as DecisionRequest<Q>;
  assertMaskable(plain);
  return plain;
}

/**
 * The checked copy as the agent's model would read it (#1707), the judge's rules (`JudgeReading`):
 * every string of the state and of the questions masked under the agent's policies, a png, jpeg or
 * webp image as it is; a detector's failure refuses the call. What the masking cost is the step's,
 * spent or not. An exhausted budget (or a cancel) aborts the execution's signal: no request is made
 * after it, nor any masking paid for.
 */
async function readForSending<const Q extends DecisionQuestions>(
  checked: DecisionRequest<Q>,
  mask: ModelReadingMask | undefined,
  live: { readonly report: (usage: UsageRecord) => void; readonly signal: AbortSignal },
): Promise<DecisionRequest<Q>> {
  live.signal.throwIfAborted();
  if (mask === undefined) return checked;
  const { JudgeReading } = await lazyLoad(import("../graph/agent-loop/judge-reading.js"));
  const reading = new JudgeReading(mask);
  try {
    const sent = await reading.request(checked);
    live.signal.throwIfAborted();
    return sent;
  } finally {
    for (const usage of reading.usage) live.report(usage);
  }
}

/** The model and provider (its `name`) a call goes to. */
export interface DecisionTarget {
  readonly model: string;
  readonly modelProvider?: string;
}

/** A workflow's resolution of a call's options through its model cascade (#1313). */
export type DecisionTargetOf = (options: DecisionModelOptions) => DecisionTarget;
