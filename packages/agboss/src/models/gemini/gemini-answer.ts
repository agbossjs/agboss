import {
  deltaOf,
  finishOf,
  finishReasonOf,
  GeminiFinishError,
  type CallNumbering,
  type Finish,
  type GeminiDelta,
  type GeminiResponse,
} from "./gemini-response.js";
import { isPossibleUsage, tokenUsageOf, type GeminiUsage } from "./gemini-pricing.js";
import type { TokenUsage } from "../../finops/usage.js";

/** How an answer ended: why the model stopped, what it used, and the model version that served it. */
export interface GeminiEnd {
  readonly finish: Extract<Finish, { readonly kind: "finished" }>;
  readonly usage: GeminiUsage | undefined;
  readonly modelVersion: string | undefined;
}

/**
 * One answer being read (#1518), whole or as the events of a stream: every event adds its delta; the
 * usage and the served model are the last the events report (a stream repeats them, running, on each),
 * so they are given once, at the end. An answer that ended in a way that is no answer is an error, never
 * a short reply.
 */
export class GeminiAnswer {
  readonly #model: string;
  readonly #numbering: CallNumbering = { responseId: undefined, next: 0 };
  #reason: string | undefined;
  #blocked: string | undefined;
  #usage: GeminiUsage | undefined;
  #modelVersion: string | undefined;
  #calls = 0;

  constructor(model: string) {
    this.#model = model;
  }

  /**
   * What the answer used so far, in the ledger's terms: carried by a failure, which the provider bills as
   * it bills a completed call. None when it reported none, or a report that is no usage (more cached
   * than sent).
   */
  get spent(): TokenUsage | undefined {
    const usage = this.#usage;
    return usage !== undefined && isPossibleUsage(usage) ? tokenUsageOf(usage) : undefined;
  }

  /** The delta of one answer or event. */
  add(response: GeminiResponse): GeminiDelta {
    // the response id numbers the tool calls, so it must be known before the first of them
    this.#numbering.responseId ??= response.responseId;
    this.#reason ??= finishReasonOf(response);
    this.#blocked ??= response.promptFeedback?.blockReason;
    this.#usage = response.usageMetadata ?? this.#usage;
    this.#modelVersion = response.modelVersion ?? this.#modelVersion;
    const delta = deltaOf(response, this.#numbering, this.#model);
    this.#calls += delta.calls.length;
    return delta;
  }

  /** How it ended. @throws GeminiFinishError when it ended in a way that is no answer. */
  end(): GeminiEnd {
    const finish = finishOf(this.#reason, this.#blocked, this.#calls > 0);
    if (finish.kind === "failed") throw new GeminiFinishError(finish.name);
    return { finish, usage: this.#usage, modelVersion: this.#modelVersion };
  }
}
