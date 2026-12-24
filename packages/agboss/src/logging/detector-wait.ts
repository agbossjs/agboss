import type { Clock } from "../infrastructure/clock.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import { DEFAULT_PII_DETECTOR_TIMEOUT } from "../pii/pii-policy.decorator.js";
import { seconds, type Milliseconds } from "../units/index.js";

/**
 * The wait of the log for a mask whose detector may answer late (#1610, #1774): each question is bounded by the mask's own
 * `detectorTimeout` and by the stop's end. The log is written in order, so a detector that is stuck would hold up every line after the
 * first by one timeout each: after a timeout the mask is not asked for a while — its lines are `MASK_FAILED` at once — and then one
 * line asks again. The pause begins with the timeout and doubles with each further one, up to a minute; an answer ends it.
 */

/** The longest pause between two questions to a stuck detector (its own timeout, when that is longer). */
const LONGEST_PAUSE = seconds(60);

/** A mask the log asks. */
export interface AskedMask {
  readonly detectorTimeout?: Milliseconds | undefined;
}

/** A detector that ran out of time: when it is asked again, and the pause that was. */
interface Stuck {
  readonly askAgainAt: number;
  readonly pause: number;
}

/** What is asked of a mask, and what stands for an answer that did not come. */
export interface MaskQuestion<TShown> {
  readonly ask: () => Promise<TShown>;
  readonly failed: TShown;
  /** Whether an answer says that the mask gave up. */
  readonly hasFailed: (shown: TShown) => boolean;
}

export class DetectorWait {
  /** By the mask itself: the workflows of an application each have one, and one's stuck detector pauses no other's lines. */
  readonly #stuck = new WeakMap<AskedMask, Stuck>();

  /** `closing` aborts at the stop's end: nothing waits past it. */
  constructor(private readonly closing: AbortSignal) {}

  /** Whether the mask ran out of time lately: it is not asked, the line is `MASK_FAILED`. */
  isPaused(clock: Clock, mask: AskedMask): boolean {
    const stuck = this.#stuck.get(mask);
    return stuck !== undefined && clock.monotonicNow() < stuck.askAgainAt;
  }

  /** The mask's answer within its bound; `failed`, never the raw value, for one that is paused, late or cut off by the stop. */
  async answerOf<TShown>(
    clock: Clock,
    mask: AskedMask,
    { ask, failed, hasFailed }: MaskQuestion<TShown>,
  ): Promise<TShown> {
    if (this.isPaused(clock, mask)) return failed;
    const timeout = mask.detectorTimeout ?? DEFAULT_PII_DETECTOR_TIMEOUT;
    const asked = clock.monotonicNow();
    const shown = await this.#within(clock, timeout, ask(), failed);
    // the stop's end says nothing of the detector
    if (this.closing.aborted) return shown;
    // a mask bounds its walk itself, by the same timeout and a timer of its own: one that gave up that late was held up too
    const isStuck = hasFailed(shown) && clock.monotonicNow() - asked >= timeout / 2;
    if (isStuck) this.#pause(clock, mask, timeout);
    else this.#stuck.delete(mask);
    return shown;
  }

  #pause(clock: Clock, mask: AskedMask, timeout: Milliseconds): void {
    const before = this.#stuck.get(mask)?.pause;
    const longest = Math.max(LONGEST_PAUSE, timeout);
    const pause = before === undefined ? timeout : Math.min(before * 2, longest);
    this.#stuck.set(mask, { askAgainAt: clock.monotonicNow() + pause, pause });
  }

  /** `masked` within the bound and the stop's end: past either it is `failed`. */
  async #within<TShown>(
    clock: Clock,
    timeout: Milliseconds,
    masked: Promise<TShown>,
    failed: TShown,
  ): Promise<TShown> {
    const own = new AbortController();
    const { closing } = this;
    const closed = new Promise<TShown>((resolve) => {
      if (closing.aborted) resolve(failed);
      else
        closing.addEventListener(
          "abort",
          () => {
            resolve(failed);
          },
          { signal: own.signal },
        );
    });
    const late = clock.sleep(timeout, own.signal).then(() => failed);
    try {
      return await Promise.race([masked, late, closed]);
    } finally {
      own.abort();
    }
  }
}

/** Whether a line's text says that its mask gave up. */
export const isFailedText = (shown: unknown): boolean => shown === MASK_FAILED;
