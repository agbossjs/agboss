import type { OutboundCallError } from "../core/error-families/effect-errors.js";
import type { MadeAttempt, OutboundCallOutcome } from "./outbound-call-types.js";

/** How a call this instance makes ended (#508): `isAnswered` once the other system answered it. */
export interface CallAnswer {
  isAnswered: boolean;
  /**
   * The attempt passed its `timeout` and its `send` is still out (#1317): its owner stays live — no
   * call of this instance reconciles or resends it — until the late answer settles it.
   */
  isLate?: boolean;
  /** The key the call may have been carried out under (#1843): set as it leaves, or once an earlier attempt is found pending. */
  sentAs?: string;
  /** Why nobody knows what became of the call (#1843), once an attempt of it ended so. */
  unknown?: OutboundCallError.Unreconciled;
  /** The attempt failed for certain, and that is recorded: the call was not carried out. */
  isFailed?: boolean;
  /** Settled when the late answer of a timed-out attempt did: its lease is kept open until then. */
  lateTail?: Promise<void>;
  /** Who made the effect the call stands for (#1621), noted for its step; none while nothing was sent or found. */
  made?: (MadeAttempt & { readonly takenBack: () => void }) | undefined;
  /** Its attempt was refused for certain (#1621): a call of the same execution that joined it was refused with it. */
  declined?: MadeAttempt | undefined;
}

/**
 * A call this instance is making now: what it does (#508: its fingerprint), its outcome and whether
 * its error, if any, is the other system's answer — whatever was thrown, an object or not.
 */
export interface LiveCall {
  readonly fingerprint: string | undefined;
  readonly outcome: Promise<OutboundCallOutcome<unknown>>;
  readonly answer: CallAnswer;
}
