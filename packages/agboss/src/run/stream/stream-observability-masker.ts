import { MASK_FAILED } from "../../pii/detector-timeout.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../../pii/observability-mask.js";
import { LOOKAHEAD, settledOf, WINDOW_CAP } from "./stream-mask-window.js";
import { provenCutOf } from "./stream-segment-cut.js";

/**
 * What the execution stream keeps of an attempt's text (#1613, #1150): one masker per `AttemptStream`, fed the model's tokens
 * as they were said (never revealed, the `Unmasker` does not run on a stream others read) and giving the text masked by the
 * workflow chain's policies, in order, to `emit` — and nothing else, ever, reaches the store.
 *
 * - no policy and no sensitive value: each token goes on as it comes;
 * - policies that answer at once (the formats, sensitive values): the text is masked in a rolling window, so a value split
 *   across tokens is never shown in pieces (`stream-mask-window.ts`);
 * - a project's detector among them that declares no `maxMatchLength`: nothing is shown before `end()`, which masks the
 *   whole text once; past the window's cap (16 KiB) it is `MASK_FAILED`, sticky for the attempt, never raw;
 * - project detectors that all declare it: the text is masked, in order, a sentence at a time, under one deadline per string
 *   (`observabilityMaskOf`); a segment its detector failed on is `MASK_FAILED`, told by the mask's rejection, not by its text.
 *   A cut is made only where it is proven that no value lies across it (`stream-segment-cut.ts`), with the newest
 *   `LOOKAHEAD` characters always waiting; where none can be proven within the window's cap, the text is `MASK_FAILED`;
 * - an attempt held for a blocking check: nothing, until `release(finalText)` — the answer once, as it passed the checks.
 */

/** The most text that waits for a sentence's end: past it, a proven cut at a whitespace is looked for. */
export const SEGMENT_CAP = 4096;

/** What a look answers when the mask itself failed. */
const FAILED = -1;

export class StreamObservabilityMasker {
  #text = "";
  #chain: Promise<void> = Promise.resolve();
  #isDropped = false;
  #isScheduled = false;
  /** How long the buffer was at the last look: the next look waits for `LOOKAHEAD` more characters of text. */
  #looked = 0;
  /** A cut could not be proven, or the mask failed: what is said after it is never shown, whatever it is. */
  #isFailed = false;
  readonly #isEmpty: boolean;
  /** Some project detector declares no `maxMatchLength`: the text waits whole for `end()`. */
  readonly #isUnbounded: boolean;
  /** The newest characters that always wait: `max(LOOKAHEAD, the declared bounds)`. */
  readonly #holdback: number;
  readonly #mask: ObservabilityMask;

  constructor(
    mask: ObservabilityMask,
    private readonly emit: (maskedDelta: string) => void,
    private readonly isHeld: boolean,
  ) {
    // nothing to mask: the built-in mask of a workflow with no policy, or a mask that says so
    this.#mask = mask;
    this.#isEmpty = mask === NO_OBSERVABILITY_MASK || mask.isEmpty === true;
    this.#isUnbounded = mask.isSyncOnly !== true && mask.maxMatchLength === undefined;
    this.#holdback = Math.max(LOOKAHEAD, mask.maxMatchLength ?? 0);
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
    else if (this.#text.length > WINDOW_CAP) this.#overgrown();
    // a detector of no declared bound: nothing is shown before the end, when the whole text is masked once
    else if (this.#isUnbounded) return;
    else if (this.#text.length - this.#looked >= this.#holdback) this.#schedule();
  }

  /** The model call ended: what waited is masked and emitted. Resolves when everything pushed was emitted, in order. */
  async end(): Promise<void> {
    // nothing waits in a held attempt or behind a mask that masks nothing: what is asked then is no text
    if (this.#mask.isSyncOnly === true) this.#settle(true);
    else this.#chain = this.#chain.then(() => this.#drained(true));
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

  /** The buffer outgrew the window's cap with no cut proven: it is dropped, never kept or shown, and the failure is sticky. */
  #overgrown(): void {
    this.#isFailed = true;
    this.#text = "";
    this.#looked = 0;
    this.#chain = this.#chain.then(() => this.#out(MASK_FAILED));
  }

  /** One look at the text for a cut, after what is queued; pushes that come before it are looked at together. */
  #schedule(): void {
    if (this.#isScheduled) return;
    this.#isScheduled = true;
    this.#chain = this.#chain.then(() => {
      this.#isScheduled = false;
      return this.#drained(false);
    });
  }

  /** Masks and emits every segment that ends at a proven cut; at the end, all that waits. A mask that fails closes the text. */
  async #drained(isEnd: boolean): Promise<void> {
    while (!this.#isDropped && this.#text !== "") {
      const text = this.#text;
      if (this.#isFailed) {
        // the boundary of what was dropped was never proven: a value may straddle it, so nothing after it is shown
        this.#text = this.#text.slice(text.length);
        this.#out(MASK_FAILED);
        continue;
      }
      if (isEnd) {
        this.#text = "";
        this.#out(await this.#maskedAsync(text));
        return;
      }
      const cut = await this.#provenCutOf(text);
      if (cut === undefined || cut === FAILED) {
        // a mask that cannot say whether a cut is safe, or nothing provable within the cap: the text is never shown raw
        if (cut === FAILED || text.length >= WINDOW_CAP) {
          this.#isFailed = true;
          this.#text = this.#text.slice(text.length);
          this.#out(MASK_FAILED);
        }
        this.#looked = this.#text.length;
        return;
      }
      this.#text = this.#text.slice(cut);
      this.#looked = this.#text.length;
      this.#out(await this.#maskedAsync(text.slice(0, cut)));
    }
  }

  async #provenCutOf(text: string): Promise<number | undefined> {
    try {
      return await provenCutOf(text, (part) => this.#maskedOrThrow(part), {
        isLong: text.length >= SEGMENT_CAP,
        holdback: this.#holdback,
      });
    } catch {
      return FAILED;
    }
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

  /** The text masked; a mask that can fail says it by rejecting (#1685): the text is never compared with the placeholder. */
  async #maskedOrThrow(text: string): Promise<string> {
    const masked =
      this.#mask.valueOrThrow === undefined
        ? await this.#mask.value(text)
        : await this.#mask.valueOrThrow(text);
    return String(masked);
  }

  async #maskedAsync(text: string): Promise<string> {
    try {
      return await this.#maskedOrThrow(text);
    } catch {
      // closed: whatever went wrong, the raw text is not shown
      return MASK_FAILED;
    }
  }
}
