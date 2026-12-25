import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { WakeRefusalKind } from "../../infrastructure/wake-refusals.js";
import type { StoreInstanceContext } from "./instance-context.js";

/**
 * What the wake demand contract (#786) plants: a tree described by what happened to it, never by the rows a store keeps —
 * the model (`wake-demand-model.ts`) reads the description, the stores' counts read their rows, and the two must agree.
 */

/** The stores the contract reads and writes, over one backing store: an erasure world (#1472) with these stores fits. */
export type WakeDemandStores = Pick<ErasureStores, "leases"> &
  Partial<Pick<ErasureStores, "records" | "pausedExecutions" | "childQueue" | "rootQueue">>;

/** The target of the wake demand contract; the set's `ErasureContractTarget` is one. */
export interface WakeDemandContractTarget extends Pick<ErasureContractTarget, "name" | "reset"> {
  world(
    context: StoreInstanceContext,
  ):
    | { readonly stores: WakeDemandStores; close?(): void | Promise<void> }
    | Promise<{ readonly stores: WakeDemandStores; close?(): void | Promise<void> }>;
}

export const RECORDS = ["none", "queued", "running", "paused", "answered", "failed"] as const;
export const LEASES = ["none", "held", "expired", "released", "retired"] as const;
export const HISTORIES = ["rest", "externally-paused", "held", "unpaused", "lifted"] as const;
export const PAUSES = ["pending", "resolved", "taken", "cancelled"] as const;
export const TIMES = ["none", "due", "future"] as const;
export const POLLS = ["none", "due", "future", "claimed"] as const;
export const RESENDS = ["none", "old", "fresh", "sent"] as const;
export const NOTICES = ["none", "due", "later", "claimed", "dead", "delivered"] as const;
export const ROOT_ROWS = ["none", "queued", "claimed", "stuck", "parked", "ended"] as const;
export const CHILD_ROWS = ["none", "queued", "held", "lost", "ended"] as const;
export const BUILDS = [undefined, "build-a", "build-b"] as const;
export const HOLD_ACTIONS = ["none", "due", "later"] as const;
/** The work a worker can refuse of a tree. */
export const REFUSALS = [
  WakeRefusalKind.Root,
  WakeRefusalKind.Ending,
  WakeRefusalKind.QueuedRoot,
  WakeRefusalKind.QueuedChild,
  WakeRefusalKind.Expiry,
  WakeRefusalKind.Reminder,
  WakeRefusalKind.Poll,
  WakeRefusalKind.Resend,
  WakeRefusalKind.Notice,
] as const;
export const REFUSERS = ["everybody", "build-a", "build-b"] as const;
export const WORKFLOWS = ["order-workflow", "refund-workflow"] as const;

/** A pause of a planted tree. */
export interface PausePlan {
  readonly status: (typeof PAUSES)[number];
  readonly expiry: (typeof TIMES)[number];
  readonly reminder: (typeof TIMES)[number];
  readonly poll: (typeof POLLS)[number];
  /** A replacement a reassignment made, and whether its channel was asked. */
  readonly resend: (typeof RESENDS)[number];
  /** Its one mailbox; a pause has one once it was sent. */
  readonly notice: (typeof NOTICES)[number];
}

/** One planted tree. */
export interface TreePlan {
  readonly id: string;
  readonly tenantId: string;
  readonly workflow: (typeof WORKFLOWS)[number];
  readonly record: (typeof RECORDS)[number];
  readonly lease: (typeof LEASES)[number];
  /** The last row of the thread's status history. */
  readonly history: (typeof HISTORIES)[number];
  readonly isCancelRequested: boolean;
  readonly isStopRequested: boolean;
  readonly isPaused: boolean;
  readonly isHeld: boolean;
  /** What the hold policy still has to do with a held tree: something now, something later, nothing. */
  readonly holdAction: (typeof HOLD_ACTIONS)[number];
  readonly isErased: boolean;
  readonly pause?: PausePlan | undefined;
  readonly rootRow: (typeof ROOT_ROWS)[number];
  /** Its queued row is a shadow of an experiment (#1665): no live call waits for it. */
  readonly isShadow: boolean;
  readonly childRow: (typeof CHILD_ROWS)[number];
  /** The build that took the tree last, launched its child, and is pinned on its queued row. */
  readonly build: (typeof BUILDS)[number];
  /** The work of it that a worker has just refused, and for whom. */
  readonly refusedKinds: readonly (typeof REFUSALS)[number][];
  readonly refusedBy: (typeof REFUSERS)[number];
}

/** A pause that asks for nothing: pending, no time on it, sent, no notice. */
export const RESTING_PAUSE: PausePlan = {
  status: "pending",
  expiry: "none",
  reminder: "none",
  poll: "none",
  resend: "none",
  notice: "none",
};

/** A tree nothing is said of, `fields` over it. */
export const treeOf = (id: string, fields: Partial<Omit<TreePlan, "id">> = {}): TreePlan => ({
  id,
  tenantId: "default",
  workflow: "order-workflow",
  record: "none",
  lease: "none",
  history: "rest",
  isCancelRequested: false,
  isStopRequested: false,
  isPaused: false,
  isHeld: false,
  holdAction: "none",
  isErased: false,
  rootRow: "none",
  isShadow: false,
  childRow: "none",
  build: undefined,
  refusedKinds: [],
  refusedBy: "everybody",
  ...fields,
});

/** The numbers of a seeded walk (mulberry32): the same seed is the same trees on every machine. */
export function randomOf(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** A tree of a seeded walk: every field drawn on its own, so combinations no operation makes in one step are met too. */
export function randomTree(id: string, random: () => number): TreePlan {
  const one = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)] as T;
  const seldom = (chance: number): boolean => random() < chance;
  const pause = seldom(0.7)
    ? {
        status: seldom(0.6) ? ("pending" as const) : one(PAUSES),
        expiry: one(TIMES),
        reminder: one(TIMES),
        poll: one(POLLS),
        resend: one(RESENDS),
        notice: one(NOTICES),
      }
    : undefined;
  const isErased = seldom(0.1);
  // a replacement nobody sent yet has told nobody
  const isUnsent = pause?.resend === "old" || pause?.resend === "fresh";
  return {
    id,
    tenantId: one(["default", "tenant-b"]),
    workflow: one(WORKFLOWS),
    record: one(RECORDS),
    lease: one(LEASES),
    history: one(HISTORIES),
    isCancelRequested: seldom(0.2),
    isStopRequested: seldom(0.15),
    isPaused: seldom(0.2),
    isHeld: seldom(0.2),
    isErased,
    pause: pause !== undefined && isUnsent ? { ...pause, notice: "none" } : pause,
    // an erasure withdraws the tree's queued row before it marks the tree erased
    rootRow: isErased ? "none" : one(ROOT_ROWS),
    isShadow: seldom(0.25),
    childRow: one(CHILD_ROWS),
    build: one(BUILDS),
    holdAction: one(HOLD_ACTIONS),
    refusedKinds: REFUSALS.filter(() => seldom(0.2)),
    refusedBy: one(REFUSERS),
  };
}
