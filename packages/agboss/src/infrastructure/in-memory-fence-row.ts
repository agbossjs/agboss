import type { InterruptMode } from "../app/interrupt-types.js";
import type { HoldReason } from "./execution-hold.js";
import type { PendingSteer } from "./execution-steer.js";
import type { TreeUndoMark } from "./execution-undo.js";

/**
 * A tree's fence as stored (#1336, ADR-0037): written by no lease operation — a lease's take,
 * renewal and release never touch it — and never pruned.
 */
export interface TreeFenceRow {
  /** When the tree's cancel was requested (#909, the `Clock`'s ms): set once, never lifted. */
  readonly cancelRequestedAt?: number;
  /**
   * How the tree's stop was requested (#1341b, `app.stop`): kept like the cancel mark, escalated from
   * `AfterStep` to `Immediate`, never lowered; `Immediate` fences the tree's new writes
   * (`checkInMemoryCancel`).
   */
  readonly stopMode?: InterruptMode;
  /** Paused from outside (#1341c, `app.pause`), with its reason: set by `requestPause`, lifted by `unpause`. */
  readonly externalPause?: { readonly reason?: string; readonly mode: InterruptMode };
  /**
   * The highest token of the root lease an `Immediate` pause fenced (#1341c): only ever raised
   * (`GREATEST`), never cleared; a write at that token or below is refused (`checkInMemoryCancel`).
   */
  readonly fencedThroughToken?: number;
  /** When the tree was erased (#1471, the `Clock`'s ms): irreversible; every write of it is refused. */
  readonly erasedAt?: number;
  /** The framework's hold (#1458): its own slot beside `externalPause`, raised by `raiseFrameworkHold`. */
  readonly hold?: {
    readonly reason: HoldReason;
    readonly heldByBuildId?: string;
    readonly heldAt: number;
    readonly liftAt: number | null;
  };
  /** The owner and the thread the tree was started for (#1471): where an erasure finds its trees. */
  readonly ownerId?: string | undefined;
  readonly threadId?: string | undefined;
  /** The root this tree is a live fork of (#1621): an erasure of the source follows it, and the source's row stays while this one lives. */
  readonly forkedFrom?: string | undefined;
  /** The hold epoch (#1458): rises each time a hold is raised on the tree, never lowered, outlives a lift. */
  readonly holdEpoch?: number;
  /** When the hold's policy acts next (#786): the hold's instant at first, `null` when nothing is left for it; goes with the hold. */
  readonly holdActionAt?: number | null;
  /** The operator's pending directive (#1529, `app.steer`): no actor; cleared by an erasure of the tree. */
  readonly pendingSteer?: PendingSteer;
  /** When the tree's lease ended (#1689, ms), stamped as the sweep removed its lease row: the GC of fence rows counts from it. */
  readonly leaseEndedAt?: number;
  /** The tree's undos, begun and finished (`beginUndo`). */
  readonly undos?: readonly TreeUndoMark[];
  /** A stop accepted while the tree was held: final. */
  readonly isHeldStop?: true;
}
