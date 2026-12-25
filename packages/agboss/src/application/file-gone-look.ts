import { createHash, randomBytes } from "node:crypto";
import type { Clock } from "../infrastructure/clock.js";
import type { FileOwner } from "../infrastructure/file.repository.js";
import type { FrameworkLog } from "../infrastructure/logger.js";
import { hours, seconds } from "../units/index.js";

/**
 * How often an instance's sweep asks whether the tree of a completed owner is gone: one read of the lease store for each owner whose
 * files are kept, so never at every sweep.
 */
export const GONE_OWNERS_EVERY = hours(1);

/** How many completed owners one pass asks the lease store about: keeps the retention sweep bounded. */
export const MAX_GONE_ASKS_PER_PASS = 100;

/** Below this many owners in a completed pass, the interval width doubles (never beyond `GONE_HASH_SPACE`). */
export const GONE_DOUBLE_BELOW = 50;

/** How long one pass may keep asking on the injected clock, measured from the first owner asked. */
export const GONE_PASS_TIME_LIMIT = seconds(10);

/** How many failures in a row end a pass early (the lease store is down). */
export const MAX_GONE_FAILURES_IN_A_ROW = 3;

/** Size of the 48-bit hash position space `[0, 2^48)`: exact in IEEE 754 doubles (`2^48 << MAX_SAFE_INTEGER`). */
export const GONE_HASH_SPACE = 2 ** 48;

const defaultSalt = (): string => randomBytes(16).toString("hex");

/** First 48 bits of SHA-256 of `(salt, NUL, tenantId, NUL, ownerId)` as a number in `[0, GONE_HASH_SPACE)`. */
export const ownerPositionOf = ({ tenantId, ownerId }: FileOwner, salt = ""): number =>
  createHash("sha256")
    .update(salt)
    .update("\u0000")
    .update(tenantId)
    .update("\u0000")
    .update(ownerId)
    .digest()
    .readUIntBE(0, 6);

/** One bounded pass of `isGone` checks started by `FileGoneLook`. */
export interface FileGonePass {
  readonly isGone: (owner: FileOwner) => Promise<boolean>;
  readonly end: (succeeded: boolean, now: Date) => void;
}

/** Optional starting state and salt generator for `FileGoneLook` (used for repeatable tests). */
export interface FileGoneLookOptions {
  readonly salt?: (() => string) | undefined;
  readonly from?: number | undefined;
  readonly width?: number | undefined;
}

interface PassState {
  readonly from: number;
  readonly to: number;
  readonly salt: string;
  askedAt: number | undefined;
  askedCount: number;
  failuresInARow: number;
  warned: boolean;
  hitLimit: boolean;
  hitFailureStop: boolean;
}

/**
 * Order-independent interval scheduler for `FileOrphanSweep.isGone`: holds only `from`, `width`, the round's random salt, and
 * when the round began. Each pass asks only owners whose salted 48-bit SHA-256 position lies in `[from, from + width)`, up to
 * `MAX_GONE_ASKS_PER_PASS` and `GONE_PASS_TIME_LIMIT` (measured from the first owner asked; the first owner is always asked).
 * Complete passes advance `from` (doubling `width` below `GONE_DOUBLE_BELOW`); limit hits keep `from` and halve `width` (moving
 * `from` by 1 if already at width 1); `MAX_GONE_FAILURES_IN_A_ROW` failures end the pass and still advance `from`; a throwing
 * listing changes nothing. A new salt is drawn each round, and a clock set back never pushes the next round past an hour from now.
 */
export class FileGoneLook {
  #from: number;
  #width: number;
  #salt: string | undefined;
  #roundStartedAt: number | undefined;
  #nextRoundAt = Number.NEGATIVE_INFINITY;
  readonly #nextSalt: () => string;

  constructor(
    private readonly check: ((owner: FileOwner) => Promise<boolean>) | undefined,
    private readonly clock: Pick<Clock, "now">,
    private readonly log?: FrameworkLog | undefined,
    options?: FileGoneLookOptions,
  ) {
    this.#nextSalt = options?.salt ?? defaultSalt;
    this.#from = options?.from ?? 0;
    this.#width = options?.width ?? GONE_HASH_SPACE;
  }

  begin(now: Date): FileGonePass | undefined {
    const { check } = this;
    if (check === undefined) return undefined;
    const nowMs = now.getTime();
    if (this.#nextRoundAt > nowMs + GONE_OWNERS_EVERY)
      this.#nextRoundAt = nowMs + GONE_OWNERS_EVERY;
    if (nowMs < this.#nextRoundAt) return undefined;
    this.#roundStartedAt ??= nowMs;
    this.#salt ??= this.#nextSalt();
    const state: PassState = {
      from: this.#from,
      to: Math.min(this.#from + this.#width, GONE_HASH_SPACE),
      salt: this.#salt,
      askedAt: undefined,
      askedCount: 0,
      failuresInARow: 0,
      warned: false,
      hitLimit: false,
      hitFailureStop: false,
    };
    const isGone = (owner: FileOwner): Promise<boolean> => this.#checkOne(owner, check, state);
    const end = (succeeded: boolean, at: Date): void => {
      this.#finish(state, succeeded, at);
    };
    return { isGone, end };
  }

  #isPastLimit(state: PassState): boolean {
    if (state.askedCount === 0) return false;
    const elapsed = this.clock.now().getTime() - (state.askedAt ?? 0);
    if (state.askedCount < MAX_GONE_ASKS_PER_PASS && elapsed < GONE_PASS_TIME_LIMIT) return false;
    state.hitLimit = true;
    return true;
  }

  async #checkOne(
    owner: FileOwner,
    check: (owner: FileOwner) => Promise<boolean>,
    state: PassState,
  ): Promise<boolean> {
    if (state.hitLimit || state.hitFailureStop) return false;
    const position = ownerPositionOf(owner, state.salt);
    if (position < state.from || position >= state.to) return false;
    if (this.#isPastLimit(state)) return false;
    state.askedAt ??= this.clock.now().getTime();
    state.askedCount += 1;
    try {
      const gone = await check(owner);
      state.failuresInARow = 0;
      return gone;
    } catch (error) {
      this.#onFailure(owner, state, error);
      return false;
    }
  }

  #onFailure(owner: FileOwner, state: PassState, error: unknown): void {
    state.failuresInARow += 1;
    if (!state.warned) {
      state.warned = true;
      this.log?.warn(
        "retention.file-gone-check-failed",
        `could not check whether completed file owner ${owner.tenantId}/${owner.ownerId} is gone (stopping the pass after ${String(MAX_GONE_FAILURES_IN_A_ROW)} failures in a row): ${String(error)}`,
        { tenantId: owner.tenantId, executionId: owner.ownerId },
      );
    }
    if (state.failuresInARow >= MAX_GONE_FAILURES_IN_A_ROW) state.hitFailureStop = true;
  }

  #finish(state: PassState, succeeded: boolean, now: Date): void {
    if (!succeeded) return;
    if (state.hitFailureStop) {
      this.#from = state.to;
    } else if (state.hitLimit && this.#width > 1) {
      this.#width = Math.max(1, Math.floor(this.#width / 2));
      return;
    } else {
      this.#from = state.to;
      if (!state.hitLimit && state.askedCount < GONE_DOUBLE_BELOW)
        this.#width = Math.min(this.#width * 2, GONE_HASH_SPACE);
    }
    if (this.#from < GONE_HASH_SPACE) return;
    const nowMs = now.getTime();
    const roundStart = Math.min(this.#roundStartedAt ?? nowMs, nowMs);
    this.#nextRoundAt = Math.min(roundStart + GONE_OWNERS_EVERY, nowMs + GONE_OWNERS_EVERY);
    this.#from = 0;
    this.#salt = undefined;
    this.#roundStartedAt = undefined;
  }
}
