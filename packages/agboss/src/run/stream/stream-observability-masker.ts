import { MASK_FAILED } from "../../pii/detector-timeout.js";
import { NO_OBSERVABILITY_MASK, type ObservabilityMask } from "../../pii/observability-mask.js";
import { BACKLOG_CAP, LOOKAHEAD, settledOf, WINDOW_CAP } from "./stream-mask-window.js";
import { NoCut, provenCutOf, type ProvenCut } from "./stream-segment-cut.js";
import { afterShown, CONTEXT_HOLDBACKS, ShownContext } from "./stream-shown-context.js";

/**
 * What the execution stream keeps of an attempt's text (#1613, #1150): one masker per `AttemptStream`, fed the model's tokens
 * as they were said (never revealed, the `Unmasker` does not run on a stream others read) and giving the text masked by the
 * workflow chain's policies, in order, to `emit` — and nothing else, ever, reaches the store.
 *
 * - no policy and no sensitive value: each token goes on as it comes;
 * - policies that answer at once (the formats, sensitive values): the text is masked in a rolling window, so a value split
 *   across tokens is never shown in pieces (`stream-mask-window.ts`);
 * - a project's detector among them that declares no `maxMatchLength`: nothing is shown before `end()`, which masks the
 *   whole text once; past the window's cap (16 KiB) it is `MASK_FAILED`;
 * - project detectors that all declare it: the text is masked, in order, a sentence at a time, under one deadline per string
 *   (`observabilityMaskOf`). A cut is made only where the text at hand proves it (`stream-segment-cut.ts`), with the newest
 *   `max(LOOKAHEAD, the declared bounds)` characters always waiting;
 * - an attempt held for a blocking check: nothing, until `release(finalText)` — the answer once, as it passed the checks.
 *
 * In both windows no cut is made after the place a value may have begun that is told only by its end (a private key,
 * `openAt`). A window with no cut at its cap, a mask that fails and a text that contradicts what was shown are `MASK_FAILED`,
 * and so is the rest of the attempt: never raw.
 */

/** The most text that waits for a sentence's end: past it, a proven cut at a whitespace is looked for. */
export const SEGMENT_CAP = 4096;

export class StreamObservabilityMasker {
  #text = "";
  #chain: Promise<void> = Promise.resolve();
  #isDropped = false;
  #isScheduled = false;
  /** How long the buffer was at the last look: the next look waits for `#pace` more characters of text. */
  #looked = 0;
  /** How much more text the next look waits for: `holdback`, twice as much after each look that asked the mask and proved no cut, up to `SEGMENT_CAP`. */
  #pace = 0;
  /** A cut could not be proven, or the mask failed: what is said after it is never shown, whatever it is. */
  #isFailed = false;
  /** Text was said after the failure: the end of the attempt tells it, as `MASK_FAILED`. */
  #isSaidAfter = false;
  readonly #isEmpty: boolean;
  /** Some project detector declares no `maxMatchLength`: the text waits whole for `end()`. */
  readonly #isUnbounded: boolean;
  /** The newest characters that always wait: `max(LOOKAHEAD, the declared bounds)`. */
  readonly #holdback: number;
  /** The newest text shown: what a project's detector says of it later has to be what was shown. */
  readonly #shown: ShownContext;
  readonly #mask: ObservabilityMask;

  constructor(
    mask: ObservabilityMask,
    private readonly emit: (maskedDelta: string) => void,
    private readonly isHeld: boolean,
  ) {
    // nothing to mask: the built-in mask of a workflow with no policy, or a mask that says so
    this.#mask = mask;
    this.#isEmpty = mask === NO_OBSERVABILITY_MASK || mask.isEmpty === true;
    // Stryker disable next-line ConditionalExpression: equivalent: #isUnbounded is only read in #grown(), which is never called when isSyncOnly === true
    this.#isUnbounded = mask.isSyncOnly !== true && mask.maxMatchLength === undefined;
    this.#holdback = Math.max(LOOKAHEAD, mask.maxMatchLength ?? 0);
    this.#pace = this.#holdback;
    this.#shown = new ShownContext(Math.min(CONTEXT_HOLDBACKS * this.#holdback, WINDOW_CAP / 2));
  }

  /** One token of the model's text, as said. */
  push(token: string): void {
    if (this.isHeld || this.#isDropped || token === "") return;
    if (this.#isEmpty) {
      this.emit(token);
      return;
    }
    if (this.#isFailed) {
      this.#isSaidAfter = true;
      return;
    }
    this.#text += token;
    if (this.#mask.isSyncOnly === true) this.#settle(false);
    else this.#grown();
  }

  /** The model call ended: what waited is masked and emitted. Resolves when everything pushed was emitted, in order. */
  async end(): Promise<void> {
    // nothing waits in a held attempt or behind a mask that masks nothing: what is asked then is no text
    if (this.#mask.isSyncOnly === true) {
      this.#settle(true);
      this.#toldAfter();
    } else
      this.#chain = this.#chain.then(async () => {
        await this.#drained(true);
        this.#toldAfter();
      });
    await this.#chain;
  }

  /** The held answer, now that the checks passed: masked once and emitted whole. */
  async release(finalText: string): Promise<void> {
    if (!this.isHeld) return;
    this.#chain = this.#chain.then(async () => {
      this.#out(await this.#maskedOrThrow(finalText).catch(() => MASK_FAILED));
    });
    await this.#chain;
  }

  /** The attempt is retracted: what waited and what is still being masked is dropped, never emitted. */
  discard(): void {
    this.#isDropped = true;
  }

  #settle(isEnd: boolean): void {
    const mask = (text: string): string => this.#mask.text(text);
    const { masked, rest } = settledOf(this.#text, mask, isEnd, this.#openAt(this.#text));
    this.#text = rest;
    if (masked !== "") this.#out(masked);
    if (rest.length > WINDOW_CAP) this.#fail();
  }

  #openAt(text: string): number {
    return this.#mask.openAt?.(text) ?? text.length;
  }

  /** What waits is dropped, never kept or shown, and the failure is sticky: its boundary was never proven, a value may straddle it. */
  #fail(): void {
    // the text outgrew its cap while a look was on its way: told already
    if (this.#isFailed) return;
    this.#close();
    this.#out(MASK_FAILED);
  }

  #close(): void {
    this.#isFailed = true;
    this.#text = "";
    // Stryker disable next-line CallExpression: equivalent: releases memory only; #shown is never read once #isFailed is true and #text is empty
    this.#shown.clear();
  }

  /** The text a project's detector masks grew: a look at it when enough is new, none when the text waits for its end. */
  #grown(): void {
    const { length } = this.#text;
    // a detector of no declared bound: nothing is shown before the end, when the whole text is masked once
    if (length > (this.#isUnbounded ? WINDOW_CAP : BACKLOG_CAP)) this.#overgrown();
    else if (!this.#isUnbounded && length - this.#looked >= this.#pace) this.#schedule();
  }

  /** The buffer outgrew what is kept: nothing more is taken in now, and the failure is told after what is queued. */
  #overgrown(): void {
    this.#close();
    this.#chain = this.#chain.then(() => {
      this.#out(MASK_FAILED);
    });
  }

  /** At the end of an attempt that failed: the text said after the failure is told once. */
  #toldAfter(): void {
    if (this.#isSaidAfter) this.#out(MASK_FAILED);
    this.#isSaidAfter = false;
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

  /** Emits every segment that ends at a proven cut, a window at a time; at the end, all that waits. A mask that fails closes the text. */
  async #drained(isEnd: boolean): Promise<void> {
    try {
      while (!this.#isDropped && this.#text !== "") {
        const window = this.#text.slice(0, WINDOW_CAP);
        if (isEnd && this.#text.length <= WINDOW_CAP) {
          await this.#finished();
          return;
        }
        const cut = await this.#provenCutOf(window);
        if (typeof cut === "string") {
          if (window.length >= WINDOW_CAP) this.#fail();
          this.#looked = this.#text.length;
          if (cut === NoCut.Unproven)
            this.#pace = Math.max(this.#holdback, Math.min(2 * this.#pace, SEGMENT_CAP));
          return;
        }
        this.#pace = this.#holdback;
        this.#text = this.#text.slice(cut.at);
        this.#looked = this.#text.length;
        this.#shown.add({ raw: window.slice(0, cut.at), masked: cut.masked });
        this.#out(cut.masked);
      }
    } catch {
      // closed: whatever went wrong, the raw text is not shown
      this.#fail();
    }
  }

  /** The end of the attempt: all that waits, masked behind what was shown; a mask that contradicts what was shown is `MASK_FAILED`. */
  async #finished(): Promise<void> {
    const text = this.#text;
    this.#text = "";
    const shown = this.#shown.text;
    const masked = afterShown(await this.#maskedOrThrow(shown.raw + text), shown);
    if (masked === undefined) this.#fail();
    else this.#out(masked);
  }

  #provenCutOf(window: string): Promise<ProvenCut | NoCut> {
    const limits = {
      isLong: window.length >= SEGMENT_CAP,
      holdback: this.#holdback,
      openAt: this.#openAt(window),
    };
    return provenCutOf(window, (part) => this.#maskedOrThrow(part), limits, this.#shown.text);
  }

  #out(masked: string): void {
    if (!this.#isDropped) this.emit(masked);
  }

  /** The text masked; a mask that can fail says it by rejecting (#1685): the text is never compared with the placeholder. */
  async #maskedOrThrow(text: string): Promise<string> {
    const masked =
      this.#mask.valueOrThrow === undefined
        ? await this.#mask.value(text)
        : await this.#mask.valueOrThrow(text);
    return String(masked);
  }
}
