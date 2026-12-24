/**
 * The newest text already shown of an attempt a project's detector masks (review 0.1.4, PR 1774, I1 and I2). A cut is proven
 * with the text at hand, but what proves it wrong may come later: a match longer than its declared bound, a match told by the
 * words before it. So the detector is asked with this much of the shown text in front, and what it says of that part has to
 * be what was shown: a match that began before the cut is told as soon as it is whole, and context before a match is read.
 */
export interface ShownText {
  /** As the model said it. */
  readonly raw: string;
  /** As it was shown. */
  readonly masked: string;
}

/** What is kept, in the text that waits for a cut: enough to tell a bound some times too small, without re-reading the whole. */
export const CONTEXT_HOLDBACKS = 4;

export class ShownContext {
  #segments: ShownText[] = [];

  /** Keeps at least `size` characters of the newest text, when as many were shown: whole segments, each ending at a cut. */
  constructor(private readonly size: number) {}

  add(segment: ShownText): void {
    this.#segments.push(segment);
    let length = this.#segments.reduce((sum, { raw }) => sum + raw.length, 0);
    for (
      let first = this.#segments[0];
      first !== undefined && length - first.raw.length >= this.size;
      first = this.#segments[0]
    ) {
      length -= first.raw.length;
      this.#segments.shift();
    }
  }

  get text(): ShownText {
    return {
      raw: this.#segments.map(({ raw }) => raw).join(""),
      masked: this.#segments.map(({ masked }) => masked).join(""),
    };
  }

  clear(): void {
    this.#segments = [];
  }
}

/** What `masked` — the mask of the shown text and what follows it — says of what follows; `undefined` when it contradicts what was shown. */
export const afterShown = (masked: string, shown: ShownText): string | undefined =>
  masked.startsWith(shown.masked) ? masked.slice(shown.masked.length) : undefined;
