import type { HeldStoreState } from "../faults/held-stores.js";
import { HoldPhase, HoldPoints } from "../faults/hold-points.js";
import { StoreHoldPoint } from "../faults/store-points.js";
import { StoreOutage } from "../faults/store-outage.js";
import type { DiscoveredSeam, SeamFaultPhase } from "./chaos-types.js";

/**
 * Where one scenario holds the primary (#1623, internal): a `runOnce` after its effect committed
 * and before the step goes on (the `Idempotency` level), a `sendOnce` after its intent is recorded
 * (`OutboundSaveIfAbsent`, after) or after `send` and before its completion (`OutboundMarkCompleted`,
 * before) — the store's own hold points, under a state of the scenario's own, never the process's.
 */

/** The seam a scenario holds, and at which phase. */
export interface ArmedSeam {
  readonly seam: DiscoveredSeam;
  readonly phase: SeamFaultPhase;
}

const isSame = (a: DiscoveredSeam, b: DiscoveredSeam): boolean =>
  a.kind === b.kind && a.name === b.name && a.occurrence === b.occurrence;

/** The store point and phase a `sendOnce` phase holds at. */
const sendHoldOf = (phase: SeamFaultPhase) =>
  phase === "after-intent-before-send-takeover"
    ? { point: StoreHoldPoint.OutboundSaveIfAbsent, phase: HoldPhase.After }
    : { point: StoreHoldPoint.OutboundMarkCompleted, phase: HoldPhase.Before };

export class SeamGate {
  /** The hold points, history and outage of this scenario's held store: apart from any other test's. */
  readonly state: HeldStoreState = {
    points: new HoldPoints(),
    recorders: new Set(),
    process: "verify-crash-recovery",
    instanceId: "",
    outage: new StoreOutage(),
  };
  #armed: ArmedSeam | undefined;
  #release: (() => void) | undefined;
  #isReached = false;

  /** Whether the primary is held now (or was). */
  get isReached(): boolean {
    return this.#isReached;
  }

  arm(armed: ArmedSeam): void {
    this.#armed = armed;
  }

  /** A primary's `runOnce` committed: held here when it is the armed one. */
  afterFencedWrite(seam: DiscoveredSeam): Promise<void> {
    const armed = this.#armed;
    if (armed?.phase !== "after-fenced-write-zombie-takeover" || !isSame(armed.seam, seam))
      return Promise.resolve();
    this.#armed = undefined;
    return new Promise<void>((resolve) => {
      this.#isReached = true;
      this.#release = resolve;
    });
  }

  /** A primary's `sendOnce` starts: the armed one's store call is held at its phase's point. */
  beforeSend(seam: DiscoveredSeam): void {
    const armed = this.#armed;
    if (armed?.seam.kind !== "sendOnce" || !isSame(armed.seam, seam)) return;
    this.#armed = undefined;
    const { points } = this.state;
    const stop = points.onHeld((operation) => {
      stop();
      this.#isReached = true;
      this.#release = () => {
        points.release(operation.holdId);
      };
    });
    points.arm(sendHoldOf(armed.phase));
  }

  /** Lets the held primary go on (nothing when it was never held). */
  release(): void {
    this.state.points.releaseAll();
    this.#release?.();
    this.#release = undefined;
  }
}
