import { ZERO_USAGE } from "../../finops/usage.js";
import type { EmbeddingAnswer } from "../handler.js";
import { billedAnswer, isPage } from "../transport/billed-answer.js";
import { partialSpendOf } from "../transport/stream-partial.js";
import { estimatedTokensOf } from "./embedding-wire.js";

/**
 * The requests of one embedding call its provider answered — each billed once answered, whether or not its answer
 * can be used (review 0.1.4 I-4, B1): their texts, and the tokens each reported.
 */
export class BilledRequests {
  readonly #requests: {
    readonly texts: readonly string[];
    tokens: number | undefined;
    isEstimated: boolean;
  }[] = [];
  /** The texts of the last answer, when it says it is a page: billed only if its body turns out to be an answer. */
  #page: readonly string[] | undefined;

  /** A request of `texts` answered 2xx — not by a page —, with the tokens known before its body is read (a header's), if any. */
  answered(response: Response, texts: readonly string[], tokens?: number): void {
    this.#page = isPage(response) && tokens === undefined ? texts : undefined;
    if (this.#page === undefined)
      this.#requests.push({ texts, tokens, isEstimated: tokens === undefined });
  }

  /** The last answer was read: the tokens its body counted; a body that counts none keeps what is known. */
  counted(tokens: number | undefined, isEstimated = false): void {
    if (this.#page !== undefined)
      this.#requests.push({ texts: this.#page, tokens: undefined, isEstimated: true });
    this.#page = undefined;
    const last = this.#requests.at(-1);
    if (last === undefined || tokens === undefined) return;
    last.tokens = tokens;
    last.isEstimated = isEstimated;
  }

  get isEmpty(): boolean {
    return this.#requests.length === 0;
  }

  /** Whether the tokens of a request are an estimate. */
  get isEstimated(): boolean {
    return this.#requests.some((request) => request.isEstimated);
  }

  /** The tokens billed: what each request reported, or an estimate of the texts of one that reported none. */
  inputTokens(): number {
    return this.#requests.reduce(
      (sum, { texts, tokens }) => sum + (tokens ?? estimatedTokensOf(texts)),
      0,
    );
  }
}

/** The input tokens as an answer gives them: marked when one request's are an estimate. */
export const inputOf = (
  billed: BilledRequests,
): Pick<EmbeddingAnswer, "inputTokens" | "isEstimated"> => ({
  inputTokens: billed.inputTokens(),
  ...(billed.isEstimated ? { isEstimated: true } : {}),
});

/** One embedding call: what `ask` throws after a request was answered carries what the answered ones billed. */
export function billedEmbedding<T>(ask: (billed: BilledRequests) => Promise<T>): Promise<T> {
  const billed = new BilledRequests();
  return billedAnswer(
    (error) => {
      if (billed.isEmpty) return undefined;
      // the request that failed the call may itself have been answered, and broken off: its share is the error's
      const own = partialSpendOf(error);
      const inputTokens = billed.inputTokens() + (own?.usage.inputTokens ?? 0);
      const isEstimated = billed.isEstimated || own?.isEstimated === true;
      return { usage: { ...ZERO_USAGE, inputTokens }, ...(isEstimated ? { isEstimated } : {}) };
    },
    () => ask(billed),
  );
}
