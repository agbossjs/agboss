import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WakeRefusalKind } from "../../infrastructure/wake-refusals.js";
import { treeOf } from "./wake-demand-data.js";
import type { DemandWorld } from "./wake-demand-world.js";
import { at, QUEUED, RefusalDesk, RUNNING, type Fields } from "./wake-refusals-desk.js";
import { HIDDEN_CASES } from "./wake-refusals-hidden.js";
import { KEPT_CASES } from "./wake-refusals-kept.js";
import { refusalOf, rowsOf } from "./wake-refusals-plant.js";

/**
 * The refusals of the wake demand (#786): what a worker looked at and did not do wakes nobody until its next attempt, and is
 * demand again as soon as anybody moves it. Nothing else reads a refusal: a claim, a sweep and a listing meet the row as before.
 */

/** For each kind, a tree that has this work and no other. */
const WORK: readonly (readonly [WakeRefusalKind, Fields])[] = [
  [WakeRefusalKind.Root, RUNNING],
  [WakeRefusalKind.Root, { record: "paused", lease: "released", history: "unpaused" }],
  [WakeRefusalKind.Root, { record: "running", lease: "none" }],
  [WakeRefusalKind.Ending, { ...RUNNING, isCancelRequested: true }],
  [WakeRefusalKind.Ending, { ...at({}), isStopRequested: true }],
  [WakeRefusalKind.Ending, { ...at({}), record: "failed" }],
  [WakeRefusalKind.Root, at({ status: "resolved" })],
  [WakeRefusalKind.QueuedRoot, QUEUED],
  [WakeRefusalKind.QueuedChild, { record: "running", lease: "held", childRow: "queued" }],
  [WakeRefusalKind.Expiry, at({ expiry: "due" })],
  [WakeRefusalKind.Reminder, at({ reminder: "due" })],
  [WakeRefusalKind.Poll, at({ poll: "due" })],
  [WakeRefusalKind.Resend, at({ resend: "old" })],
  [WakeRefusalKind.Notice, at({ notice: "due" })],
];

/** Refuses every row of the tree but that of `kind`. */
async function refuseOthers({ leases }: RefusalDesk, kind: WakeRefusalKind): Promise<void> {
  for (const other of Object.values(WakeRefusalKind)) {
    const found = rowsOf(treeOf("tree-1"))[other];
    if (other === kind || found === undefined) continue;
    const version = await leases.wakeVersionOf(found);
    if (version !== undefined) await leases.refuseWake(refusalOf(found, version));
  }
}

export function registerRefusals(open: () => Promise<DemandWorld>): void {
  describe("refused work", () => {
    let desk: RefusalDesk;
    beforeEach(async () => {
      desk = new RefusalDesk(await open());
    });
    afterEach(() => desk.world.close());

    for (const [kind, fields] of WORK)
      it(`${kind}: ${JSON.stringify(fields)} counts until it is refused; a refusal of any other kind hides nothing`, async () => {
        await desk.planted(fields);
        await refuseOthers(desk, kind);
        expect(await desk.demand()).toBe(1);
        expect(await desk.refuse(kind)).toBe(true);
        expect(await desk.demand()).toBe(0);
      });
    for (const [name, run] of Object.entries({ ...HIDDEN_CASES, ...KEPT_CASES }))
      it(name, () => run(desk));
  });
}
