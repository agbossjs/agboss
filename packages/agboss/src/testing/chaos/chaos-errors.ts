import { causeOptionOf } from "../../core/errors.js";
import type { DiscoveredSeam, SeamFaultPhase } from "./chaos-types.js";

/** What `verifyCrashRecovery` fails with (#1623): each message opens with its `[code]`. */

/** The invariants a takeover must keep. */
export type CrashRecoveryCode =
  /** The clean run reached no `Idempotency` seam: nothing would be verified. */
  | "chaos.no-idempotency-seams"
  /** A seam's `execute` / `send`, or a `recordSideEffect` key, ran more often than in the clean run. */
  | "chaos.duplicate-side-effect"
  /** An undo action ended twice for one undone step. */
  | "chaos.undo-twice"
  /** The thawed primary was not refused: it went on past the takeover. */
  | "chaos.zombie-not-fenced"
  /** The other instance never took the tree over, or never ended it. */
  | "chaos.tree-unfinished"
  /** The recovered run ended elsewhere, or with another output, than the clean one. */
  | "chaos.output-mismatch"
  /** The primary never reached the seam the scenario held. */
  | "chaos.seam-not-reached";

/** Where a violation was found: the seam and the phase it was held at. */
export interface CrashRecoverySite {
  /** The seam held; absent for the run as a whole. */
  readonly seam?: DiscoveredSeam;
  /** The phase it was held at. */
  readonly faultPhase?: SeamFaultPhase;
}

/** An invariant a takeover broke, at its seam and phase. */
export class CrashRecoveryViolationError extends Error {
  /** `CrashRecoveryViolationError`. */
  override name = "CrashRecoveryViolationError";

  constructor(
    /** Which invariant. */
    readonly code: CrashRecoveryCode,
    /** Where it broke. */
    readonly site: CrashRecoverySite,
    detail: string,
    cause?: unknown,
  ) {
    const { seam, faultPhase } = site;
    const where =
      seam === undefined
        ? ""
        : ` at ${seam.kind} "${seam.name}" #${String(seam.occurrence)}${faultPhase === undefined ? "" : ` (${faultPhase})`}`;
    super(`[${code}]${where}: ${detail}`, causeOptionOf(cause));
  }
}
