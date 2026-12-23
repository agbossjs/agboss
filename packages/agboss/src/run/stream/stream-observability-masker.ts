import { MASK_FAILED } from "../../pii/detector-timeout.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../../pii/observability-mask.js";
import { settledOf } from "./stream-mask-window.js";

/**
 * What the execution stream keeps of an attempt's text (#1613, #1150): one masker per `AttemptStream`, fed the model's tokens
 * as they were said (never revealed, the `Unmasker` does not run on a stream others read) and giving the text masked by the
 * workflow chain's policies, in order, to `emit` — and nothing else, ever, reaches the store.
 *
 * - no policy and no sensitive value: each token goes on as it comes;
 * - policies that answer at once (the formats, sensitive values): the text is masked in a rolling window, so a value split
 *   across tokens is never shown in pieces (`stream-mask-window.ts`);
 * - a project's detector among them: the text is masked, in order, a sentence at a time, under the one deadline of a walk
 *   (`observabilityMaskOf`); a segment its detector failed on is `MASK_FAILED`, told by the mask's rejection, not by its text;
 * - an attempt held for a blocking check: nothing, until `release(finalText)` — the answer once, as it passed the checks.
 */

/** A sentence's end, or a line's: where a project's detector gets the text it is asked about. */
const SENTENCE_END = /[.!?]\s|\n/gu;

/** The most text that waits for a sentence's end: past it, the text up to the last whitespace — or, with none, the cap's worth — is masked. */
export const SEGMENT_CAP = 4096;

export class StreamObservabilityMasker {
  #text = "";
  #chain: Promise<void> = Promise.resolve();
  #isDropped = false;
  readonly #isEmpty: boolean;
  readonly #mask: ObservabilityMask;

  constructor(
    mask: ObservabilityMask,
    private readonly emit: (maskedDelta: string) => void,
    private readonly isHeld: boolean,
  ) {
    // nothing to mask: the built-in mask of a workflow with no policy, or a mask that says so
    this.#mask = mask;
    this.#isEmpty = mask === NO_OBSERVABILITY_MASK || mask.isEmpty === true;
  }

  /** One token of the model's text, as said. */
  push(token: string): void {
    if (this.isHeld || this.#isDropped || token === "") return;
    if (this.#isEmpty) {
      this.emit(token);
      return;
    }
    this.#text += token;
    if (this.#mask.isSyncOnly === true) this.#settle(false);
    else this.#segment(false);
  }

  /** The model call ended: what waited is masked and emitted. Resolves when everything pushed was emitted, in order. */
  async end(): Promise<void> {
    // nothing waits in a held attempt or behind a mask that masks nothing: what is asked then is no text
    if (this.#mask.isSyncOnly === true) this.#settle(true);
    else this.#segment(true);
    await this.#chain;
  }

  /** The held answer, now that the checks passed: masked once and emitted whole. */
  async release(finalText: string): Promise<void> {
    if (!this.isHeld) return;
    this.#queue(finalText);
    await this.#chain;
  }

  /** The attempt is retracted: what waited and what is still being masked is dropped, never emitted. */
  discard(): void {
    this.#isDropped = true;
  }

  #settle(isEnd: boolean): void {
    const { masked, rest } = settledOf(this.#text, (text) => this.#mask.text(text), isEnd);
    this.#text = rest;
    if (masked !== "") this.#out(masked);
  }

  /** The text up to the last sentence end (or, at the cap, the last whitespace), queued for the project's detector. */
  #segment(isEnd: boolean): void {
    for (let cut = isEnd ? this.#text.length : this.#cutOf(); cut > 0; cut = this.#cutOf()) {
      const segment = this.#text.slice(0, cut);
      this.#text = this.#text.slice(cut);
      this.#queue(segment);
      if (isEnd) return;
    }
  }

  #cutOf(): number {
    let cut = 0;
    for (const match of this.#text.matchAll(SENTENCE_END)) cut = match.index + match[0].length;
    if (cut > 0 || this.#text.length < SEGMENT_CAP) return cut;
    const space = this.#text.search(/\s\S*$/u) + 1;
    return space > 0 ? space : this.#capCut();
  }

  /** No break in a text of the cap: it is cut there, never between the two halves of a surrogate pair (that waits for its second half). */
  #capCut(): number {
    const last = this.#text.charCodeAt(SEGMENT_CAP - 1);
    const cut = last >= 0xd800 && last <= 0xdbff ? SEGMENT_CAP + 1 : SEGMENT_CAP;
    return cut <= this.#text.length ? cut : 0;
  }

  #out(masked: string): void {
    if (!this.#isDropped) this.emit(masked);
  }

  /** Masks `text` after everything queued before it, and emits it; the stream's order is the order of the calls. */
  #queue(text: string): void {
    this.#chain = this.#chain.then(async () => {
      this.#out(await this.#maskedAsync(text));
    });
  }

  async #maskedAsync(text: string): Promise<string> {
    try {
      // a mask that can fail says it by rejecting (#1685): the text is never compared with the placeholder
      const masked =
        this.#mask.valueOrThrow === undefined
          ? await this.#mask.value(text)
          : await this.#mask.valueOrThrow(text);
      return String(masked);
    } catch {
      // closed: whatever went wrong, the raw text is not shown
      return MASK_FAILED;
    }
  }
}
