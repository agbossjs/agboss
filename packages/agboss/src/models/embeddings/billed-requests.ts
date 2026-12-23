import { ZERO_USAGE } from "../../finops/usage.js";
import { billedAnswer } from "../transport/billed-answer.js";
import { partialSpendOf } from "../transport/stream-partial.js";
import { estimatedTokensOf } from "./embedding-wire.js";

/**
 * The requests of one embedding call its provider answered — each billed once answered, whether or not its answer
 * can be used (review 0.1.4 I-4, B1): their texts, and the tokens each reported.
 */
export class BilledRequests {
  readonly #requests: { readonly texts: readonly string[]; tokens: number | undefined }[] = [];

  /** A request of `texts` answered 2xx, with the tokens known before its body is read (a header's), if any. */
  answered(texts: readonly string[], tokens?: number): void {
    this.#requests.push({ texts, tokens });
  }

  /** The last answered request's tokens as its body counted them; a body that counts none changes nothing. */
  counted(tokens: number | undefined): void {
    const last = this.#requests.at(-1);
    if (last !== undefined && tokens !== undefined) last.tokens = tokens;
  }

  get isEmpty(): boolean {
    return this.#requests.length === 0;
  }

  /** The tokens billed: what each request reported, or an estimate of the texts of one that reported none. */
  inputTokens(): number {
    return this.#requests.reduce(
      (sum, { texts, tokens }) => sum + (tokens ?? estimatedTokensOf(texts)),
      0,
    );
  }
}

/** One embedding call: what `ask` throws after a request was answered carries what the answered ones billed. */
export function billedEmbedding<T>(ask: (billed: BilledRequests) => Promise<T>): Promise<T> {
  const billed = new BilledRequests();
  return billedAnswer(
    (error) => {
      if (billed.isEmpty) return undefined;
      // the request that failed the call may itself have been answered, and broken off: its share is the error's
      const broken = partialSpendOf(error)?.usage.inputTokens ?? 0;
      return { usage: { ...ZERO_USAGE, inputTokens: billed.inputTokens() + broken } };
    },
    () => ask(billed),
  );
}
